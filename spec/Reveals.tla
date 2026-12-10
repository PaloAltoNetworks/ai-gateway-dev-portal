---------------------------- MODULE Reveals ----------------------------
(* Show key: a sealed key value leaves the portal at most once.

   Code: server.js revealKey, gateway.js ownSealedKey, reveals.js claim (kubeLog; fileLog and memoryLog run
   GET + check + PUT as one serial step, which is a subset of these behaviours).

   A request reads the workspace's user keys once (ownSealedKey), takes the id <key>/<seal> it wants and the
   set own.sealed of every <key>/<seal> on a key now, then claims the id in the reveal log: GET, and if the id
   is not there, PUT the log with the id added and, by keep(), other workspace entries dropped. The PUT carries
   the GET's resourceVersion, so a write in between makes it fail with 409 and the claim reads again. The value
   is sent only after a PUT that added the id.

   Prune selects the pruning rule:
     "snapshot"  up to 1.18.0: drop every entry not in own.sealed
     "written"   drop an entry not in own.sealed only if it was written before this request read the keys
     "retire"    from 1.18.1 (reveals.js prune): an entry not in own.sealed and written before the read is marked
                 retired (kept); it is dropped once retired for more than D; a request past start + D reads its
                 key again before it sends (server.js revealKey)
     "none"      never drop
   CAS = FALSE is a mutation: the PUT ignores resourceVersion. Recheck = FALSE: "retire", but a late request
   sends without reading its key again.

   Time: now, in ticks. An entry's stamps are the ticks it was written and retired; a request records the tick
   it read the keys. The code uses wall time: D is LATE_MS, and it widens each comparison by SKEW_S for the
   difference between replicas' clocks.

   Left out: several workspaces (keep() never touches another workspace's entries), who owns which key
   (ownership only decides who may ask), the 5-try limit and failed calls (both end in "not shown"),
   the 5-second cache of shown() (it only colours the list). *)
EXTENDS Naturals, FiniteSets

CONSTANTS Keys, Reqs, MaxSeal, Prune, CAS, D, MaxTime, Recheck

ASSUME Prune \in {"snapshot", "written", "retire", "none"} /\ CAS \in BOOLEAN /\ D \in Nat /\ MaxTime \in Nat \ {0}

Entries == Keys \X (1..MaxSeal)
NoKey == CHOOSE k \in Keys : TRUE
Absent == [w |-> 0, r |-> 0]       \* w: tick written (0 = not in the log); r: tick retired (0 = live)

VARIABLES
  now,      \* the clock
  seal,     \* seal[k]: the sealed value now in key k's description; a rotation writes a new one
  log,      \* the reveal log (ConfigMap data): log[e] = [w, r]
  ver,      \* the ConfigMap's resourceVersion
  pc,       \* each request: idle, get, decide, show, done
  want,     \* the id it claims, <<key, seal>>
  snap,     \* own.sealed as it read it
  start,    \* tick it read the keys
  readLog, readVer,   \* the GET's answer
  shown     \* shown[e]: how many times value e left the portal

vars == <<now, seal, log, ver, pc, want, snap, start, readLog, readVer, shown>>

Stamp == [w : 0..MaxTime, r : 0..MaxTime]

TypeOK ==
  /\ now \in 1..MaxTime
  /\ seal \in [Keys -> 1..MaxSeal]
  /\ log \in [Entries -> Stamp]
  /\ ver \in Nat
  /\ pc \in [Reqs -> {"idle", "get", "decide", "show", "done"}]
  /\ want \in [Reqs -> Entries]
  /\ snap \in [Reqs -> SUBSET Entries]
  /\ start \in [Reqs -> 0..MaxTime]
  /\ readLog \in [Reqs -> [Entries -> Stamp]]
  /\ shown \in [Entries -> Nat]

Init ==
  /\ now = 1
  /\ seal = [k \in Keys |-> 1]
  /\ log = [e \in Entries |-> Absent]
  /\ ver = 0
  /\ pc = [r \in Reqs |-> "idle"]
  /\ want = [r \in Reqs |-> <<NoKey, 1>>]
  /\ snap = [r \in Reqs |-> {}]
  /\ start = [r \in Reqs |-> 0]
  /\ readLog = [r \in Reqs |-> [e \in Entries |-> Absent]]
  /\ readVer = [r \in Reqs |-> 0]
  /\ shown = [e \in Entries |-> 0]

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<seal, log, ver, pc, want, snap, start, readLog, readVer, shown>>

(* The admin console rotates key k (or makes it) and seals the new value into its description. *)
Rotate(k) ==
  /\ seal[k] < MaxSeal
  /\ seal' = [seal EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<now, log, ver, pc, want, snap, start, readLog, readVer, shown>>

(* revealKey -> gw.ownSealedKey: one fresh read of the workspace's user keys. *)
ReadKeys(r, k) ==
  /\ pc[r] = "idle"
  /\ want' = [want EXCEPT ![r] = <<k, seal[k]>>]
  /\ snap' = [snap EXCEPT ![r] = {<<j, seal[j]>> : j \in Keys}]
  /\ start' = [start EXCEPT ![r] = now]
  /\ pc' = [pc EXCEPT ![r] = "get"]
  /\ UNCHANGED <<now, seal, log, ver, readLog, readVer, shown>>

(* kubeLog.claim: GET the ConfigMap. *)
Get(r) ==
  /\ pc[r] = "get"
  /\ readLog' = [readLog EXCEPT ![r] = log]
  /\ readVer' = [readVer EXCEPT ![r] = ver]
  /\ pc' = [pc EXCEPT ![r] = "decide"]
  /\ UNCHANGED <<now, seal, log, ver, want, snap, start, shown>>

(* if (cur[id]) return false: 410 ALREADY_SHOWN *)
Already(r) ==
  /\ pc[r] = "decide"
  /\ readLog[r][want[r]].w # 0
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<now, seal, log, ver, want, snap, start, readLog, readVer, shown>>

(* keep(): what becomes of entry e (present in the log the request read) when it writes. *)
Kept(r, e) ==
  LET s == readLog[r][e]
      gone == e \notin snap[r] /\ s.w < start[r]   \* off its key, by a read taken after it was written
  IN CASE Prune = "snapshot" -> IF e \in snap[r] THEN s ELSE Absent
       [] Prune = "written"  -> IF gone THEN Absent ELSE s
       [] Prune = "retire"   -> IF ~gone THEN s
                                ELSE IF s.r = 0 THEN [s EXCEPT !.r = now]
                                ELSE IF now > s.r + D THEN Absent ELSE s
       [] Prune = "none"     -> s

(* withEntry(cur, id, keep), then the PUT with the GET's resourceVersion. *)
PutOk(r) ==
  /\ pc[r] = "decide"
  /\ readLog[r][want[r]].w = 0
  /\ CAS => readVer[r] = ver
  /\ log' = [e \in Entries |->
               IF e = want[r] THEN [w |-> now, r |-> 0]
               ELSE IF readLog[r][e].w # 0 THEN Kept(r, e) ELSE Absent]
  /\ ver' = ver + 1
  /\ pc' = [pc EXCEPT ![r] = "show"]
  /\ UNCHANGED <<now, seal, want, snap, start, readLog, readVer, shown>>

(* 409: another replica wrote first, read again. *)
PutConflict(r) ==
  /\ pc[r] = "decide"
  /\ readLog[r][want[r]].w = 0
  /\ CAS /\ readVer[r] # ver
  /\ pc' = [pc EXCEPT ![r] = "get"]
  /\ UNCHANGED <<now, seal, log, ver, want, snap, start, readLog, readVer, shown>>

Late(r) == Prune = "retire" /\ Recheck /\ now > start[r] + D

(* noStore(res, secret): the value leaves. *)
Show(r) ==
  /\ pc[r] = "show"
  /\ ~Late(r)
  /\ shown' = [shown EXCEPT ![want[r]] = @ + 1]
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<now, seal, log, ver, want, snap, start, readLog, readVer>>

(* "retire" only: past its deadline, the request reads the key again (ownSealedKey) and sends the value only if
   the key still carries it; otherwise it answers that the key was rotated. One read: a seal never comes back. *)
ReadAgain(r) ==
  /\ pc[r] = "show"
  /\ Late(r)
  /\ shown' = IF seal[want[r][1]] = want[r][2] THEN [shown EXCEPT ![want[r]] = @ + 1] ELSE shown
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<now, seal, log, ver, want, snap, start, readLog, readVer>>

Next ==
  \/ Tick
  \/ \E k \in Keys : Rotate(k)
  \/ \E r \in Reqs : \/ \E k \in Keys : ReadKeys(r, k)
                     \/ Get(r) \/ Already(r) \/ PutOk(r) \/ PutConflict(r) \/ Show(r) \/ ReadAgain(r)

Spec == Init /\ [][Next]_vars

(* The promise: each sealed value is shown at most once. *)
ShownAtMostOnce == \A e \in Entries : shown[e] <= 1

(* A value that was shown stays in the log while it is still on its key. *)
ShownStaysRecorded == \A e \in Entries : (shown[e] > 0 /\ seal[e[1]] = e[2]) => log[e].w # 0

=============================================================================
