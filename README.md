# Job Application Agent

Chrome extension that fills out job applications on any HR site. A local Node process (the bridge) connects it to Claude Code on your own subscription. No API key. Only you can submit.

**Status:** Claude fills forms and asks about what it doesn't know. Review, field pills and the Knowledge tab are not built yet. **Check the form yourself before you submit.**

Tests: `npm test` (needs Chrome, and the bridge stopped).

```
Side panel  ⇄  WebSocket 127.0.0.1:8787  ⇄  Bridge (Node)  ⇄  Claude Code
    ⇅
Content script on the page
```

## Docs

- [REQUIREMENTS.md](REQUIREMENTS.md): what it must do, scope, done criteria
- [SPEC.md](SPEC.md): how it's built
- [mock-popup.html](mock-popup.html): clickable side panel mock, open in a browser

## Running

1. Log in to Claude Code
2. `npm install`, put your resume and other files (PDF, DOCX, TXT, MD) in `knowledge/`, then `npm start`
3. Chrome → `chrome://extensions` → Developer mode → Load unpacked → `extension/`
4. Click the extension icon on a job page to open the panel. For local files such as `test/form.html`, turn on "Allow access to file URLs" in the extension's details
5. Type something like "fill this out"
