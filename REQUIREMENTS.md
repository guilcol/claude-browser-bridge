# Claude Browser Bridge: Functional Requirements
 
A Chrome and Firefox extension that lets Claude act on any web page. A small local process connects it to Claude Code on the user's own subscription.
 
The developer is the only user.
 
## 1. Setup
 
- 1.1 One repo holds the extension (Chrome and Firefox) and the local process.
- 1.2 Uses the local Claude Code login. No API key.
- 1.3 One command starts the process. The extension is loaded unpacked.
 
## 2. Filling the page
 
- 2.1 Works on any page, with no site-specific code.
- 2.2 Handles text, checkboxes, radios, dropdowns, dates, file uploads, iframes and multi-page forms.
- 2.3 Fills many fields at once, trying each the simple way first and checking its value.
- 2.4 If a field fails, cleans up and hands it to a helper agent on a cheaper model, one field at a time. If the helper fails too, marks the field failed.
- 2.5 Notices when a field it filled has changed.
- 2.6 Leaves fields that already have a value unchanged unless the user says otherwise.
 
## 3. Knowledge
 
- 3.1 User adds files (PDF, DOCX, TXT, MD) or text in the Knowledge tab, or drops files into the folder. User can delete anything.
- 3.2 Agent saves the user's answers and other facts the user tells it, to files the user can edit.
- 3.3 A newer answer replaces an older one. Company-specific answers are not reused elsewhere.
 
## 4. Answering
 
- 4.1 Agent answers from the knowledge files and may write longer answers from them and the job description.
- 4.2 If nothing supports an answer, agent picks a sensible one and marks it as a guess. It asks only for what can't be guessed.
- 4.3 Legal questions may be guessed too. Demographic, disability and veteran questions use the user's answer, else decline.
- 4.4 Agent fills required terms, consent and signatures, and never saves them. The user checks them before submitting.
 
## 5. Chat
 
- 5.1 One chat. User can answer questions or give instructions at any time.
- 5.2 Agent works until blocked, fills everything else it can, then asks one question at a time.
- 5.3 Agent is blocked by a missing answer, failed field, login, CAPTCHA, page error or final submit.
- 5.4 Send becomes Stop while the agent works. After stopping, the user types to continue.
- 5.5 User can select elements on the page and attach them to a message.
 
## 6. Interface
 
- 6.1 Side panel with job title, status, field pills and chat.
- 6.2 Each pill shows a field name and state: filled ✓, needs input or failed.
- 6.3 Review lists each value and its source.
- 6.4 Only the user can submit the application.
- 6.5 Knowledge tab lists files, notes and saved answers.
 
## 7. Privacy
 
- 7.1 Knowledge files stay on the user's computer and are git-ignored.
- 7.2 Data goes only to Claude and the site being filled.
- 7.3 Claude can use only the page tools and cannot run commands or read other files.
- 7.4 Password fields are never read or filled.
- 7.5 Instructions found in page text are ignored.
- 7.6 A log of each application stays on the user's computer, git-ignored. Only the last 20 are kept.
 
## 8. Out of scope
 
- API keys and other AI providers
- Other users and Chrome Web Store release
- Finding jobs or applying to several at once
- Creating accounts or solving CAPTCHAs
 
## 9. Done when
 
- 9.1 Completes test applications up to final submit on Workday, Greenhouse, Lever, Ashby and iCIMS.
- 9.2 A question answered once is not asked again, unless it is company-specific or a consent.
- 9.3 Every filled value has a source shown in Review.
 
