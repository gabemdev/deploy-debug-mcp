# Design

Each section is a decision, the reason for it, and what it costs.

## Tying a container to a pull request

The obvious check is to compare the image's commit with the PR's head commit. It fails for most images built in CI. On `pull_request` events GitHub checks out a temporary merge of the PR and its base branch, and `github.sha` is that merge commit. An image labelled with it matches nothing you can see on the PR.

So the server checks, in this order (`src/match.ts`):

1. The label equals the PR's head commit.
2. The label equals the PR's current merge commit. After a merge this is also the commit that deploy workflows run on.
3. The label is a commit whose parent is the PR's head. This covers a temporary merge that GitHub has replaced since.
4. There is no label, but the image tag contains the commit hash or `pr-N`. This is reported as probable.

If a label exists and disagrees, the tag is ignored, because tags get moved and labels do not.

A miss is useful too. If the repository has a container on the host built from another commit, the answer is that the change was never deployed.

**Cost:** one more API request for each unknown commit, up to 10.

## Finding the cause in a log

`src/excerpt.ts` does four things: clean each line, narrow to the failing step, score lines, and spend a character budget on the best ones.

**Why rules and not a language model?** The caller is already a language model. A second one would add cost, delay and another way to be wrong. The rules take under a millisecond on a typical log, and any choice they make can be traced to a pattern.

**Why half the budget goes to the end of the step.** A step usually stops where it broke, so the last lines are good evidence whatever they say. On the tuning set, giving them half worked better than giving them none, or 70%. The other half goes to the highest scoring lines wherever they are, because test runners print a summary after the real error.

**Why repeated errors count once.** A retry loop can print the same line 900 times. Lines that differ only in numbers or hashes are treated as the same message.

**Cost:** an error with none of the known words is only found if it is near the end.

## How it was measured

- **Split by project.** Logs from one project look alike. If one project were in both halves, the score would reward memorising its format.
- **The same budget for every method.** Otherwise the method that prints more wins.
- **A strong baseline.** Beating the end of the log is easy, because logs often end with cleanup. The harder baseline starts from the line where CI reported the failure. The gap there is 7.4 points, not 20.4. At a budget of 8,000 characters it shrinks to 3.2, so the method helps most when context is tight.
- **Intervals by project.** Ten logs from one project are not ten independent results. The interval resamples whole projects, which makes it wider and more honest.
- **What it does not show.** It measures whether the right lines are in front of the agent. It does not measure whether the agent then fixes the bug.

## Reading only the latest start of a container

A container that keeps restarting writes the same crash again and again. The server asks Docker for logs since the last start. Docker's timestamps have nanoseconds and JavaScript dates have milliseconds, so the timestamp is passed on as text. Rounding it could let in lines from the start before.

The demo exposed a second problem. Between two crashes, such a container is briefly "running", and an early version called it healthy if it looked at that moment. Now a container that Docker has restarted and that has been up for under a minute counts as looping. The cost is that a container which has just recovered is reported as broken for its first minute.

## Naming the changed file to look at

The server compares the PR's changed files with the paths in the failure output. The first trace of a real PR missed the culprit, because the image copies `demo/app.js` to `/app/app.js`. A bare file name is weak evidence, since many projects have several files called `index.js`. So it now counts only in a stack trace, outside dependencies, and is reported as "same file name, different path".

## Exit code 137

People often read 137 as out of memory. It only means SIGKILL, which `docker kill` and a slow `docker stop` also cause. Docker has an `OOMKilled` flag, but it cannot be trusted to be set: the same demo container that sets it on one machine did not set it on GitHub's runners. So the server states a memory kill as fact only when Docker recorded one. If the flag is missing and the container has a memory limit, it calls a memory kill likely and names the alternatives.

## Read-only

An agent that debugs production will read text written by strangers. The defence that holds is having nothing dangerous to call. Restarting a container or re-running a job would be handy, and is left out for that reason.

## stdio only

The server runs as a subprocess of the agent and uses the user's own access. An HTTP version would need its own login, and would put Docker access behind a network port.
