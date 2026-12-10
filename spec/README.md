# Show key, model-checked

`Reveals.tla` is a TLA+ model of Show key: a sealed key value leaves the portal at most once, across tabs,
devices and replicas sharing one reveal log. Check it with [everystate](https://www.npmjs.com/package/everystate)
(no Java):

```sh
cd spec
npx everystate -workers auto Reveals.tla                                # the rule up to 1.18.0: fails (exit 12)
npx everystate -workers auto -config RevealsRetire.cfg Reveals.tla      # the rule from 1.18.1: passes (exit 0)
```

| Config | Rule | Result |
|---|---|---|
| `Reveals.cfg` | Up to 1.18.0: a claim drops every entry not in the keys it read | Fails: a shown value is no longer recorded, so it can be shown again |
| `RevealsWritten.cfg` | Drop only entries written before the request read the keys | Fails |
| `RevealsNoPrune.cfg` | Never drop | Passes, 4.0M states |
| `RevealsRetire.cfg` | From 1.18.1: retire, drop later, a late request reads its key again | Passes, 44.7M states |
| `RevealsRetire4.cfg` | The same, 1 key, 3 values, 4 requests | Passes, 216.8M states (about 25 min, 12 GB) |
| `RevealsRetireNoCas.cfg` | Mutation: the write ignores `resourceVersion` | Fails, as it must |
| `RevealsRetireNoRecheck.cfg` | Mutation: a late request sends without reading its key again | Fails, as it must |

Bounds: 2 keys, 3 requests, 2 values per key, unless the config says otherwise. Each request runs once.

## What each action stands for

| Action | Code |
|---|---|
| `Rotate` | The admin console rotates or makes a key and seals the new value into its description |
| `ReadKeys` | `server.js` `revealKey` → `gateway.js` `ownSealedKey`: one read of the workspace's user keys |
| `Get`, `Already`, `PutOk`, `PutConflict` | `reveals.js` `claim` (the ConfigMap's GET and PUT; the file and memory logs do all of it as one step) |
| `Kept` inside `PutOk` | `reveals.js` `prune` |
| `Show`, `ReadAgain` | `revealKey` sending the value; a late one reads the key again first |

Time is in ticks. The code uses wall time: `D` is `LATE_MS`, and each comparison is widened by `SKEW_S` for
clock differences between replicas.

Left out: several workspaces (pruning never touches another workspace's entries), who owns which key, the
5-try limit and failed calls (both end in "not shown"), the 5-second cache of `shown()`, and the key read
being paged.

Last confirmed against the code at 1.18.1. `RevealsRetire4.cfg` was last run before the constant `Deadline`
was renamed `Recheck` and the action `Recheck` renamed `ReadAgain`; nothing else changed. When you change
`revealKey`, `ownSealedKey` or `reveals.js`, check the model still says what the code does, and rerun.
