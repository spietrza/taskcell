# Human active time per factory PR

Proposal for #1786 follow-up. Status: **prototype, unvalidated**. Nothing may be published as minutes until validated on at least 20 PRs (`MIN_VALIDATION_PRS`; `publishableMinutes()` returns `null` before that).

## Method

1. Collect timestamps of human events for a PR: hub and desktop interactions (approve, comment, steer, open run view) and GitHub review events (review submitted, review comment, PR comment by a human, label by a human). Exclude bot/agent actors.
2. Sessionize: events less than 5 minutes apart form one session. A session counts its span plus a 30 s floor per session (so a lone click is not 0).
3. Active minutes per PR = sum over sessions. Prototype: `src/core/active-time.ts` (`activeHumanMs`).

## Validation (required before publishing)

- Pick 20+ merged PRs. For each, have the human reviewer self-report active minutes (diary or timer) and compare to the estimate.
- Report median and p90 absolute error and the sign of bias; tune idle gap (try 2/5/10 min) on half the PRs, check on the rest.
- Until then report only event counts and session counts, not minutes.

## Known biases

- Reading time with no event (reviewing a diff in the browser or locally) is undercounted; the idle gap is a guess.
- Idle gap overcounts when a person leaves a tab open and interacts again within the gap.
- The per-session floor is arbitrary; it favours PRs with many short sessions.
- Work outside observed surfaces (local checkout, IDE, chat, calls) is invisible.
- Hub/desktop events may be missing for CLI-only users; GitHub events only exist for GitHub-hosted PRs.
- Attribution: one human touching several PRs in the same minute is double counted.
- Bot-authored events mislabelled as human (shared tokens) inflate the figure.
- Self-report used for validation is itself noisy and biased.
