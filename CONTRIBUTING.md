# Contributing

The most useful thing you can add is a ready-made listener for something you check by hand.

## Set up

```sh
git clone https://github.com/akshit9162/fourtheye && cd fourtheye
npm install
npm test
```

You need Node 22 or newer. `node src/cli.js` runs your copy in place of the installed `fourtheye`.

## Add a listener to the index

1. Copy the closest file in [`listeners/index`](listeners/index) and change it. `wakes` finishes the sentence "wakes you when...", and each entry in `params` needs an example.
2. See what it hears. Nothing runs:

   ```sh
   echo '{ "use": "your-listener", "with": { "name": "value" }, "do": { "type": "log" } }' > /tmp/try.json
   node src/cli.js try /tmp/try.json 20
   ```

3. Check that a plain request finds it: `node src/cli.js find "what someone would type"`.

An index entry can't run commands or hold a password.

## Change the code

- Add a test that fails without your change.
- Don't add a runtime dependency. The Node standard library does everything except email.
- A new field goes in the table in [`docs/listeners.md`](docs/listeners.md).
- [AGENTS.md](AGENTS.md) has the rules a change must not break. They apply to people too.

AI tools are fine. Say in the pull request what they wrote and how you checked it.

Report security problems [privately](SECURITY.md).
