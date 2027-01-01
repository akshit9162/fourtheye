# fourtheye against an agent on a timer

88 real incidents from the GitHub, Claude, OpenAI, Cloudflare and Vercel status pages, 6 to 30 December 2026.

| | Agent runs | Runs with nothing new | Incidents missed | Median wait | Longest wait | Already over when heard |
|---|---|---|---|---|---|---|
| fourtheye, checking every 2 min | 88 | 0 | 0 | 1 min | 2 min | 0 of 72 |
| agent every 5 min | 7200 | 7112 | 0 | 3 min | 5 min | 1 of 72 |
| agent every hour | 600 | 517 | 0 | 35 min | 60 min | 20 of 72 |

Run it yourself in about 20 seconds: `node bench/timer.js`

- **What is real:** the incidents and their times, and fourtheye's own code deciding when to wake.
- **What is worked out:** every wait, from the incident's posting time to the next check. The replay runs faster than life, so waits can't be timed, and fourtheye's limit of 20 runs an hour is raised for it.
- **The timers get the best case:** one run reads all five pages, never fails, and never repeats old news.
- **72, not 88:** the other 16 were posted after they had ended, so nothing could have caught them in time.
- **The cost gap is small here.** With Claude Haiku, a run that found nothing cost about $0.0016 at list price (3 runs, one page each). That is under $1 for the hourly timer's 517 empty runs. A bigger model or a longer prompt costs more.
- **One kind of source.** Status pages were chosen because their history is public. Many also offer email or webhooks, so this doesn't show how fourtheye does on the things that send neither.
