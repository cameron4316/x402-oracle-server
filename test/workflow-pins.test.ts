// Every third-party action in a workflow is pinned to a full commit, with the version it stands for
// in a comment. A version tag such as @v4 can be moved to different code; a commit cannot.
// When updating an action: change the commit and the comment together, and confirm the commit is
// the one the version tag points at (git ls-remote <repository> refs/tags/<version>).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const workflows = readdirSync(root + '.github/workflows')
  .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
  .map((f) => '.github/workflows/' + f);
const files = [...workflows, 'gate/action.yml'];

test('every action used in a workflow is pinned to a commit, with its version in a comment', () => {
  const pinned = /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40} # v\d+(\.\d+){0,2}$/;
  let seen = 0;
  const versions = new Map<string, Set<string>>();
  for (const file of files) {
    for (const [i, line] of readFileSync(root + file, 'utf8').split('\n').entries()) {
      const used = /^\s*(?:-\s*)?uses:\s*(.+?)\s*$/.exec(line)?.[1];
      if (used === undefined) continue;
      seen++;
      if (used.startsWith('./')) continue; // an action in this repository
      assert.match(used, pinned, `${file}:${i + 1} is not pinned to a commit with a version comment: ${used}`);
      const [action, rest] = used.split('@');
      versions.set(action, (versions.get(action) ?? new Set()).add(rest));
    }
  }
  assert.ok(seen > 20, `expected to find the workflows' actions, found ${seen}`);
  // One commit per action across the repository, so an update cannot be left half done.
  for (const [action, pins] of versions) assert.equal(pins.size, 1, `${action} is pinned to more than one commit: ${[...pins].join(', ')}`);
});
