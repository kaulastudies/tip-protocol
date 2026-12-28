# Node 2.10.1, tested on real nodes

Rama Chandra, 28 December 2026. Node 2.10.1 is TIP pull request 489, commit 29b46c0c. "Ours" is the same release together with our four open changes, pull requests 486, 487, 488 and 490 (commit 3d898db8).

The workflow "Node 2.10.1 check" runs all of this in public:

| Test | What it shows |
|---|---|
| Storage tests on Postgres, 2.10.1 alone and with ours | Seven test files. Whatever a record holds, a node reads back after a restart what it had in memory |
| Three nodes, 2.10.1 on Postgres | A network on 2.10.0 is updated one node at a time while records arrive |
| Three nodes, with ours and the new commit rule | The same, and the new commit rule starts at round 121, during the test |
| Three nodes, 2.10.1 on SQLite | The same on the other database |

The full Node suite with ours runs in the checks of our trial pull request.

## What one run with three nodes does
1. Starts three nodes on 2.10.0. People register and sign content on all three, all the time.
2. Updates node 3, then node 1, then node 2. After each one the network must go on.
3. Takes node 3 back to 2.10.0 and forward again.
4. Sends requests that no record may be made from: too many levels, a number too large, a name with a character that cannot be stored. Each must be answered with 400.
5. Changes a key and revokes a person.
6. Kills all three nodes at once and starts them again.

After each part, every record a node accepted must be committed on all three nodes, and TIP's own `compare-history.js` must say SAME.

## Run it yourself
```
git clone https://github.com/kaulastudies/tip-protocol && cd tip-protocol
git checkout trial/node-2.10.1-check
research/node-2.10.1/prepare.sh /tmp/net
python3 research/node-2.10.1/rolling.py /tmp/net new sqlite
```
It needs Node 24, Python 3 and git. For Postgres, use `new postgres` with a local server (see the first lines of `rolling.py`).

## What this does not prove
- Three nodes on one machine are not the live network. We have no access to TIP's test cluster.
- No media uploads, and no load on the search index.
