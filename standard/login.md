# Login

A login is the proof that a person has signed in: an access token that lasts minutes, and a refresh token that buys the next one and can be spent once. It can end at any time, at the provider or here.

## Rules

### login.1 A refresh token is spent once

When the access token has less time left than the owner of the login states, whoever asks for the login gets a refreshed one. All who ask meanwhile share that one refresh. A refresh that has begun is finished, also when nobody waits for it any more, because the provider may already have taken the old token.

Several processes can share a login. So the stored one is read again when there was none, before its token is spent, and again before anything that came of it is stored. What another process has stored in the meantime is the login.

### login.2 Only the provider ends a login

- When the provider says that the login is over, it is removed, and the person is signed out.
- Anything else says nothing about the login, and it stays: no network, no answer in time, a refusal of the request and not of the login, a page that something on the way to the provider put there. The login is used for as long as its access token lasts. After that the call fails, and the next one tries again.

Without the first, a program asks forever for a login that is gone. Without the second, an outage signs everyone out.

### login.3 Signing out holds at once

The login is forgotten here first and ended at the provider second, so that nobody stays signed in because the network is away. A login that cannot be forgotten is not ended either, and the person hears about it. So they do when the provider could not be told.

What a refresh brings back later does not undo that, and it does not replace a new login either.

### login.4 The newest token is the one that is ended

A sign-out that meets a refresh waits for it and ends the token it brought back. The old one is spent, and a provider takes a spent token that shows up again for a stolen one, and can end every login of that person. The new one would stay alive with nobody who knows it.

### login.5 A refreshed login that could not be saved is not lost

The save fails, and whoever asked hears about it. The next one who asks saves what the refresh brought back and does not spend the old token again.

## Cases

`keep` holds one login and does something with it at certain times. A login has the name of its refresh token.

| Field | Meaning |
| --- | --- |
| `stored` | The login at the start, or `null`. `lasts` is the time its access token has left. |
| `early` | A login with less time left than this is refreshed. |
| `within` | How long one request to the provider may take. |
| `provider` | What the provider does with each refresh. The last one repeats. `after` delays it. `grants` is the new login, `over` says that the login has ended, `refuses` that this request was wrong, `away` that it cannot answer now, `page` answers with something that is not from the provider, and `hang` never answers. |
| `endFails` | The provider cannot be told that a login ends. |
| `saveFails` | How many of the first changes to the stored login fail. |
| `do` | What happens, `at` which time: `ask` for the login, `signIn` with a new one, `signOut`, `look` at what is stored, or another process stores a login, `elsewhere`. With `leaves`, whoever did it stops waiting after that time. |
| `expect` | `answers` has one entry for each thing that was done: the name of the login or `null` as `login`, or a `failure`, where `peer` is the name of the other side. An `ask` and a `look` answer with a login, and one who left has only `left`. `took` is the least and the most time. `stored` is the login at the end, `spent` are the tokens that were spent, in order, and `ended` those that were ended at the provider. |
