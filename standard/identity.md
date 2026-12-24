# Identity

Identity is how a program knows that this device, file, person, or process is the one it dealt with before, and what that allows.

## Rules

### identity.1 Trust that was given to one thing is not given to another

Remember everything that tells two things apart, and one part that is unique, such as a serial number. Compare all of it. The answer is one of three:

| Answer | When |
| --- | --- |
| `same` | Every part matches, and both have the same unique part. |
| `different` | Any part differs. |
| `unsure` | The parts match, and at least one side has no unique part. An empty one counts as none. |

`unsure` is not `same`. The program asks again, or explains why it does not have to.

### identity.2 The system says who is calling, not the caller

A service takes the identity of its caller from something the caller cannot choose: the operating system's record of the other end of a socket, or a signature it checks. A name, a path, or a number inside the request is a claim. Only the owner is admitted unless the service says otherwise, and an administrator is not the owner.

### identity.3 A program gets only what it was given

A child process receives the variables every program needs (`PATH`, `HOME`, `USER`, `LANG`, `TMPDIR`) and nothing else. Anything more is passed by name, because the environment is where secrets travel and most programs print it when they fail.

## Cases

`match` compares a `remembered` thing with one that is `seen`. Each has `parts` and may have a `unique` part. `expect` is the answer.

`caller` compares the user who owns a service with the user the system reports for its `caller`. `expect` is `admitted` or `refused`.

`program` starts a child process that prints one variable. When the child sees it, it has the value of the parent.

| Field | Meaning |
| --- | --- |
| `parent` | Variables set in the parent. |
| `grants` | Variables passed on by name. |
| `prints` | The variable the child prints. |
| `expect` | Whether the child `sees` it. |
