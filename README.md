# Claude Browser Bridge

Chrome and Firefox extension that lets Claude act on any web page: fill forms, read, click. A local Node process (the bridge) connects it to Claude Code on your own subscription. No API key. Only you can submit.

**Status:** Claude fills forms and asks about what it doesn't know. Review, field pills and the Knowledge tab are not built yet. **Check the form yourself before you submit.**

Tests: `npm test` (needs Chrome, or another Chromium browser set in `CHROME`; Firefox tests are skipped if it isn't installed, `FIREFOX` sets its path). They use port 8788, so a running bridge on 8787 is fine.

```
Side panel  ⇄  WebSocket 127.0.0.1:8787  ⇄  Bridge (Node)  ⇄  Claude Code
    ⇅
Content script on the page
```

## Test pages

`test-pages/` has standalone forms for trying the agent by hand. Open one in Chrome and ask the agent to fill it. `npm test` doesn't use them.

- `playground.html`: 35 kinds of input, each with an expected value. Click Finish for speed and accuracy results as JSON
- `form-benchmark.html`: ordinary 3-step form, with metrics at the end
- `modal-1.html`: one scrollable modal with dropdowns and date pickers
- `torture-1.html`: 4-step form that is annoying on purpose: delays, odd validation, popups

## Docs

- [REQUIREMENTS.md](REQUIREMENTS.md): what it must do, scope, done criteria
- [SPEC.md](SPEC.md): how it's built

## Running

1. Log in to Claude Code
2. `npm install`, put your resume and other files (PDF, DOCX, TXT, MD) in `knowledge/`, then `npm start`
3. Chrome → `chrome://extensions` → Developer mode → Load unpacked → `extension/`
   - Firefox 162+ → `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `extension/manifest.json`. Gone after a Firefox restart, load it again. It can't act on `file:` pages, so serve test pages over `http://localhost`
4. Click the extension icon on a job page to open the panel. For local files such as `test/form.html`, in Chrome, turn on "Allow access to file URLs" in the extension's details
5. Type something like "fill this out"
