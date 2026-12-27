# The standard

Software breaks at its boundaries: where it calls something, runs something, stores something, trusts something, or shows something, and where a change of it reaches people. This folder says what must happen at each one, without naming a language. Every implementation in this repository follows it, and every rule has cases that prove it.

| Boundary | The question it answers | Rules | Cases |
| --- | --- | --- | --- |
| Failure | Something went wrong. What does a person hear, and what the one who repairs it? | [failure.md](failure.md) | [failure.json](failure.json) |
| Call | The other side is slow, silent, or says no. What happens? | [call.md](call.md) | [call.json](call.json) |
| Work | Something running in the background stops or hangs. Who notices? | [work.md](work.md) | [work.json](work.json) |
| State | The process dies halfway through a change. What is true afterwards? | [state.md](state.md) | [state.json](state.json) |
| Identity | Who or what is this, and what may it reach? | [identity.md](identity.md) | [identity.json](identity.json) |
| Link | A connection stays open for days, and dies without a word. What was missed? | [link.md](link.md) | [link.json](link.json) |
| Delivery | Something has to arrive, and nobody is watching. Did it? | [delivery.md](delivery.md) | [delivery.json](delivery.json) |
| Service | Somebody else asks this program for something. Who may, how much, and what do they hear? | [service.md](service.md) | [service.json](service.json) |
| Login | Someone has signed in, and that can end at any time. Is it still true? | [login.md](login.md) | [login.json](login.json) |
| View | What does a person see before, during, and after all of that? | [view.md](view.md) | [view.json](view.json) |
| Language | Someone is in front of it. Which of its languages does it speak? | [language.md](language.md) | [language.json](language.json) |
| Log | It failed yesterday, and nobody was there. What happened? | [log.md](log.md) | [log.json](log.json) |
| CI | A change wants to reach people. What is proven first, and how long does everyone wait? | [ci.md](ci.md) | [ci.json](ci.json) |

CI lies around the app and not in it. The shared workflows are its one implementation, for every language.

## One type per boundary

Each implementation gives a boundary one type, and that type cannot be used without answering its question. A call cannot start without a deadline. Stored data cannot be opened without a version. A call site never invents its own answer, because that is how one of them ends up without any. When there is no answer, all of them give the same type, a [failure](failure.md).

## Cases

A case is data: a situation and what must be true afterwards. Each file groups its cases by the type they exercise, and the last section of each rule file explains the fields.

- `id` names the case, `rule` is the rule it proves, and `says` is the sentence a test report shows.
- Times are milliseconds. An implementation runs them on a virtual clock where its language has one.
- An implementation runs every case. When its platform cannot support one, its test names the case and the reason, and an unnamed case that does not run is a failure.

## Changing the standard

1. Write the rule, or change it.
2. Add a case that fails without it.
3. Make every implementation pass.

A rule without a case is an opinion, so the check refuses one.
