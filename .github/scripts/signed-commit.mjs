#!/usr/bin/env node
// Prints a GraphQL createCommitOnBranch request for the uncommitted changes in the working tree. Sent with
// `gh api graphql --input`, it makes a commit that GitHub signs, which main's ruleset requires; a `git push`
// from a workflow would be unsigned. dependencies.yml uses it for the version commit on Dependabot's branch.
//
//   REPO=owner/name node .github/scripts/signed-commit.mjs BRANCH EXPECTED_HEAD_SHA "message" > request.json
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export function request({ repo, branch, head, message, additions, deletions }) {
  return {
    query: 'mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }',
    variables: { i: {
      branch: { repositoryNameWithOwner: repo, branchName: branch },
      expectedHeadOid: head,
      message: { headline: message },
      fileChanges: { additions, deletions },
    } },
  };
}

function main() {
  const [branch, head, message] = process.argv.slice(2);
  const repo = process.env.REPO;
  if (!branch || !/^[0-9a-f]{40}$/.test(head || '') || !message || !repo) {
    console.error('usage: REPO=owner/name signed-commit.mjs BRANCH HEAD_SHA MESSAGE');
    process.exit(2);
  }
  const changed = execFileSync('git', ['diff', '--name-status', '--no-renames', 'HEAD'], { encoding: 'utf8' })
    .split('\n').filter(Boolean).map(l => l.split('\t'));
  if (!changed.length) { console.error('nothing to commit'); process.exit(1); }
  const additions = changed.filter(([s]) => s !== 'D').map(([, path]) => ({ path, contents: readFileSync(path).toString('base64') }));
  const deletions = changed.filter(([s]) => s === 'D').map(([, path]) => ({ path }));
  process.stdout.write(JSON.stringify(request({ repo, branch, head, message, additions, deletions })));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
