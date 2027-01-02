# Can a model write a good wake-up rule?

Someone says "wake my agent if the payroll file has not arrived by 6 in the evening on the last day of the month". A model reads fourtheye's docs and writes the rule. The rule then runs in fourtheye itself, on a clock that jumps, against events the model never saw. It is right only if every wake came on time and no other did.

31 requests, two tries each, no tools and no chance to test. 2 January 2027:

| Model | 14 plain requests | 17 harder ones |
|---|---|---|
| Claude Opus 5.6 | 28 of 28 | 34 of 34 |
| Claude Sonnet 5.6 | 28 of 28 | 34 of 34 |
| Claude Haiku 5.5 | 22 of 28 | 30 of 34 |

The harder ones have two conditions with different waits, amounts in another unit, senders who pretend to be someone else, and deadlines by weekday or month end. Four can't be done with fourtheye, and there the right answer is to say so. A rule that wakes for everything gets none right, and neither does one that never wakes.

## What this does not show

- **It is a pilot.** The best two models have nothing left to get wrong, so it can't tell them apart.
- **Nobody independent has checked the answers.** One person wrote the requests and the expected wakes, with Claude, and Claude models are what was tested.
- **The requests are clearer than what people type.**
- An 18th hard request was dropped: it was marked impossible, and two models found a way to do it.
- A first run of the plain requests was thrown out, because the models had not been shown the list of operators. Four of Haiku's misses used `(?i)`, which JavaScript doesn't accept. The docs now say that rules ignore case.

The idea of testing this way comes from [Real Work Takes Time](https://arxiv.org/abs/2612.45175), which proposes a stricter protocol with independent labels.

```sh
node bench/rules/check.js hard                                     # the hand-written rules get every request right
node bench/rules/score.js bench/rules/answers-hard-2027-01-02.json # score the saved answers
node bench/rules/ask.js haiku 1 hard > answers.json                # ask again; uses your Claude plan
```

Leave out `hard` for the plain requests.
