# Deployment examples

**Non-normative.** Nothing in `src/` references anything here, and no part of
Conduit behaves differently because of these files. They exist so the two worked
examples in `docs/deployment/` have something concrete to point at.

There are deliberately two, so neither reads as canonical:

| File | Shape |
|---|---|
| `single-host.env` | Conduit and one inference engine on one machine, one model serving both roles |
| `split-host.env` | Always-on Conduit, separate inference host, two models across two roles |

Copy one to `.env` at the repository root and edit it. Both are copies of the
same `.env.example` with different values filled in — there is no third format
to learn.
