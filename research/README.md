# Research record: twelve faults in TIP, and the proof for each

Rama Chandra, 27 December 2026. Base for the newest work: TIP main `a51439a3`, node 2.10.0.

The TIP team reported some of these faults, and we found the others. Each one is shown the same way. We run the same tests twice: on TIP's code without the change, where they must fail, and with the change, where they must pass. The run in GitHub Actions ("Research proofs") does this in public, and it fails if a number differs from the table.

| Finding | What is right with the change | Why it matters | Without it | With it | State | Where |
|---|---|---|---|---|---|---|
| `key-history-sqlite` | A profile update after a key change no longer rewrites the earlier keys (SQLite) | Without the old keys, a person's older signatures can no longer be checked properly. | 2 fail | 86 pass | Merged into TIP, 15 December | pull request 424, issue 420 |
| `no-show-escalation` | A review that nobody decided closes, also when its author had escalated it by hand | An author's post could stay stuck in review for good. | 4 fail | 34 pass | Merged into TIP, node 2.9.27 | pull request 436 |
| `compare-history` | The history check cannot say SAME after comparing nothing | A tool that says SAME without comparing gives false safety. | 3 fail | 10 pass | Merged into TIP, 23 December | pull request 475 |
| `records-after-restart` | Records that a node has accepted survive its restart | A lost revocation means that a stopped agent or person stays active. | 11 fail | 14 pass | Merged into TIP, 23 December | pull request 474, issue 472 |
| `records-after-repair` | A record that a snapshot repair removed is proposed again | A record that only this node held would disappear during a repair. | 5 fail | 8 pass | Merged into TIP, 24 December | pull request 484 |
| `configured-database` | A node that cannot open its database stops, instead of starting a new chain | The node said ok on an empty chain, so nobody would notice. | 9 fail | 94 pass | In review on TIP | pull request 487, issue 485 |
| `restart-catch-up` | A restarted node that is only behind fetches what it missed, not the whole state | Loading the whole state for a few seconds away gets slower as TIP grows. | 23 fail | 136 pass | In review on TIP | pull request 488, issue 472 |
| `stalled-sync` | A sync to a peer that stops reading ends after 60 seconds, so the peer can connect again | One silent connection blocked a node until someone restarted it. | 7 fail | 9 pass | Solved by the team in its own way | issue 478, trial 11 here |
| `issue-291` | An ID longer than 30 characters is refused, not shortened | Two long IDs could become one number, and the second person is refused. | 5 fail | 14 pass | In review on TIP | pull request 490, issue 291, trial 22 here |
| `issue-29` | On SQLite, two joining nodes can load the snapshot at the same time | The second node could not finish joining. | 7 fail | 7 pass | Public trial, all checks green | trial 23 here |
| `one-batch-per-round` | On SQLite, a round that begins again sends the batch already signed for it | A busy database could make a small network stand still. | 2 fail | 3 pass | Public trial, all checks green | trial 25 here |
| `older-database` | The first start on an older release's database resumes where the node really stood | After an update, one node could differ from the others. | 10 fail | 12 pass | Public trial, green on the second run | trial 24 here |

"Fail" counts the tests that fail without the change. "Pass" counts all tests in the same files with it.

## Run one yourself

```
git clone https://github.com/kaulastudies/tip-protocol && cd tip-protocol
git checkout trial/research-record
node research/prove.mjs                 # the list
node research/prove.mjs issue-291       # one finding
```

It needs Node 24 and git. It works in a temporary copy and changes nothing in the checkout. The commits, test files and expected numbers are in `findings.json`.

## What this does not prove

- These are tests on one machine, not the live network. We have no access to TIP's test cluster.
- `issue-29` and `one-batch-per-round` happen only on SQLite. A node on Postgres is not concerned.
- `issue-291` is small: no ID document that we know has more than 30 letters and digits.
- `older-database`: in its first full run here, 8 of 9 checks passed. One older test, where a network grows from one node to two, waited 60 seconds and stopped. That check passed when it ran again, and the test passed 15 of 15 times on our machine, with the change and also on TIP main. A slow test machine is likely, but not proven.
- A pull request in review, or a trial, is a proposal. The team decides.
