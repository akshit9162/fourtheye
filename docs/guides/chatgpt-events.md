# Wake ChatGPT from an email, a file or a price

ChatGPT can [subscribe to events](https://developers.openai.com/plugins/build/mcp-events) from an MCP server. [fourtheye](../../README.md) is one that hears things which send no webhook: an inbox, a folder, a calendar, a web page.

**Not tried with a live ChatGPT account yet.** It follows OpenAI's guide and is tested against a stand-in, so tell us [what happens](https://github.com/akshit9162/fourtheye/issues).

1. Save this as `~/.fourtheye/listeners/client-notes.json`. It offers new files in a folder; any other source works the same way.

   ```json
   {
     "id": "client-notes",
     "use": "new-file",
     "with": { "path": "~/Documents/client-notes" },
     "do": { "type": "event", "description": "A new note from a client", "filters": { "type": "data.type" } }
   }
   ```

2. Get an https address that forwards to `http://127.0.0.1:7457`, for example with Cloudflare Tunnel or Tailscale Funnel. It must reach the whole port, without a path in front.
3. Start fourtheye with that address:

   ```sh
   npm install -g fourtheye
   FOURTHEYE_SHARE=1 FOURTHEYE_PUBLIC_URL=https://fourtheye.example.com fourtheye run
   ```

4. In ChatGPT, add an MCP server with the address `https://fourtheye.example.com/mcp` and OAuth. Choose dynamic client registration (DCR) if it asks.
5. A page opens with a code. Check that it is the one you opened, then run the command it shows, `fourtheye approve <code>`, on the computer fourtheye runs on.
6. Ask ChatGPT: "Watch client-notes and tell me what each note is about."

**What ChatGPT can see.** Only what listeners with an `event` action hear. `fourtheye disconnect` ends its access.

**Limits.** fourtheye has to stay on. ChatGPT decides which plans and chats can use events; see OpenAI's guide.
