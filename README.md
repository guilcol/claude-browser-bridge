<p align="center"><img src="docs/logo.svg" width="120" alt=""></p>

# Claude Browser Bridge

A browser extension that lets your Claude subscription fill out forms, click and read on any web page.

You open a side panel, say "fill this out", and Claude works through the page.

![Claude filling out a job application from the side panel, then listing its guesses](docs/demo.gif)

It works in Chrome and Firefox, and runs on your Claude Code login, so you don't need an API key.

**It makes mistakes, so check the form before you send it.** Claude is told not to submit unless you say it can, but that's an instruction, not a hard lock.

## Setup

You need Node and Claude Code, logged in.

1. Run `npm install`, then `npm start`. Leave it running.
2. Load the extension:
   - **Chrome:** go to `chrome://extensions`, turn on Developer mode, click Load unpacked and pick the `extension/` folder.
   - **Firefox (162 or newer):** go to `about:debugging#/runtime/this-firefox`, click Load Temporary Add-on and pick `extension/manifest.json`. Firefox forgets it when you restart, so you'll have to load it again.
3. Open a page with a form and click the extension icon.
4. In the context tab, add your resume, notes or anything else Claude should know about you (PDF, DOCX, TXT or MD).
5. Go back to the chat tab and tell it what to do.

## Your data

Your files stay in the `knowledge/` folder on your computer, which git ignores. Claude does read them, along with the page you're on, so that text gets sent to Anthropic. Files you add under Attachments are only uploaded to forms, and Claude doesn't read them.

## How it works

The extension can't talk to Claude Code directly, so a small Node program (the bridge) sits in between:

```
Side panel  ⇄  Bridge (Node, on your computer)  ⇄  Claude Code
    ⇅
The page you're on
```

If you want the details, [SPEC.md](SPEC.md) explains how it's built, [REQUIREMENTS.md](REQUIREMENTS.md) covers what it's meant to do, and [extension/README.md](extension/README.md) goes through the extension code.

## Try it on a fake form

`test-pages/playground.html` has 35 kinds of input, with a score at the end.

Open it straight from disk, open the extension, and go nuts. The agent might avoid clicking the final step, so make sure you tell him to.

## Tests

`npm test` runs everything in headless Chrome, plus Firefox if you have it. If it can't find your browser, set the path in `CHROME` or `FIREFOX`. You can leave the bridge running while you test.

## License

[MIT](LICENSE)
