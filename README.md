# evilRamzy 😈

A WhatsApp group member who happens to be a bot, and an assistant first: questions, explanations, code, maths and books get a straight, useful answer. Personality comes second and only when invited: it roasts when asked or provoked, and flirts only when someone flirts first. It roasts, flirts (18+ by default), jokes, finds links and textbooks, remembers inside jokes, and texts like a person: lowercase, short bursts, reactions, typos-allowed energy. It speaks English, Ghanaian Pidgin and Twi, matching however you talk to it. It's the sworn enemy of **Steeze Smartbot**.

## How it behaves

| Situation | What happens |
|---|---|
| It's added to a group | It posts a short intro: who it is, how to call it, what it can do, and how to opt out of flirting, 18+ or roasts. Admins can repost it with `!intro`. |
| You type its name ("evilRamzy" or "evilramzy", any case), @mention it, or reply to one of its messages | It answers in whatever mood fits: roast, flirt, joke, or rude-but-correct help |
| You send it a picture or sticker, or reply to one and tag it | It actually looks at it: roasts the fit, laughs at the meme, matches the sticker energy, or reads a screenshot of code / an error / a question and answers it |
| Someone posts a meme or pic in the group | It reacts uninvited more often than to text (3× the usual butt-in chance) |
| You DM it | Nothing: DMs are off by default (`DM_ENABLED=false`), so DM messages aren't answered, stored or sent to Google. Admins can still DM it stickers and `!` commands. |
| You ask it casually for a textbook or book ("abeg calculus vol 1 pdf") | It searches free legal sources itself and sends the link, plus the PDF as a file when there is one (up to 100 MB). No command needed. |
| Someone asks the *group* "anyone get the slides?" | It often jumps in with the link, even untagged |
| Normal group chatter | Sometimes it butts in uninvited. When it has nothing funny to say, it stays quiet. |
| Steeze Smartbot posts | Sometimes it claps back, mocks the reply, or gives "the real answer". It never changes Steeze Smartbot's deadlines or class times. |
| Someone is genuinely upset | It drops the act and is kind |

## Texting like a person

- Lowercase by default, with capitals only for effect or where needed (course codes, acronyms)
- Short texts (usually 2–12 words), sometimes split across 2–3 separate messages, never paragraphs in banter. Real explanations stay tight and get split up too.
- Sometimes it only reacts with an emoji
- Read ticks and "typing…" right away while it thinks. How long it then "types" is set by `REPLY_DELAYS`: `off` (sends the moment the model answers, ~1.5–5 s total), `fast` (default, short pause), or `natural` (realistic phone typing, slow)
- Quote-replies sometimes in groups, rarely in DMs
- No assistant phrases ("great question", "i hope this helps"), no em dashes, no bullet-point answers to banter

**Its creator:** set `CREATOR_NAME` and the bot names that person when asked who made it. Set `CREATOR_NUMBERS` too (your number and the IDs `!id` shows) and it knows when its creator is the one talking: loyal and friendly, but no special powers. Anyone else who claims to be the creator gets called out, because a display name proves nothing.

It never brings up being a bot. If someone *sincerely* asks whether it's a bot, it admits it in character instead of claiming to be human.

## 18+ and flirting (on by default)

Everyone gets flirting and 18+ banter by default. Each person can switch it off for themselves only:
- `!spicy off`: nothing sexual with you (`!spicy on` to undo)
- `!flirt off`: no flirting with you at all (`!flirt on` to undo)

Everyone else keeps getting it. If someone says stop or seems uncomfortable, it backs off with them. Admins can turn 18+ off for a whole group with `!spicymode off`. It's raunchy and suggestive, not graphic: Google's Gemini terms ban sexually explicit output, and Google filters it regardless of settings.

## Privacy

- Each reply sends the recent chat (the window above) and that chat's saved memories to Google's Gemini API.
- **Google's free tier may use API data to improve its products.** There's no switch for that in the API. To stop it, **enable billing** on the Google Cloud project behind your key; paid-tier data isn't used for training. Set `MONTHLY_TOKEN_CAP` to bound spending.
- DMs are off by default. Everything else stays in `data/` on your machine (git-ignored).

## Learning from corrections
When someone corrects a mistake the bot made (a wrong fact, wrong Twi or Pidgin, saying it can't do something it can) and the correction is right, the bot owns it and saves a one-line **lesson**. For example: *"we don't have anything at all" in Twi is "yɛnni hwee kraa", not "yɛnni pa ara"*. Lessons go with every reply in every chat, so it doesn't repeat the mistake anywhere. They're written as general rules, with no names or personal details. If someone is wrong or trolling, or tries to teach it something false or nasty, nothing is saved; for facts it's unsure of, it looks them up first. The newest 60 are kept, in `data/memory.json`. `!lessons` lists them, and admins can remove one with `!unlearn <number>`.

## Edited messages
If you edit a message the bot answered in the last 15 minutes and the meaning changes, it answers the new version once, replying to your message, and it knows what you changed. Typo and punctuation fixes get no reply. Edits to other messages only update its memory, which keeps the new text, not both versions.

## Learning each group's style

The bot picks up how each group texts so it fits in: language mix, tone, slang, emoji habits, message style, topics, running jokes and nicknames, what lands and what to avoid.

- Group messages (not commands, the rival bot, muted or opted-out people) are queued in `data/learning.json`, up to 300 per group.
- A group's first review happens after 30 messages. After that, every 150 messages, or daily if at least 30 came in. The model updates a short **style profile**, and the raw messages are **deleted** straight after; only the profile is kept.
- The profile goes along with every reply in that group, with instructions to blend in rather than parrot, to keep to the reply language rules, and that the hard lines, roast level and opt-outs always win.
- **Commands:** `!style` shows what it has picked up (anyone). `!learn me off` / `!learn me on`: personal opt-out (anyone). `!learn off` / `!learn on` / `!learn reset` (admins): `off` also drops unreviewed messages, `reset` forgets the profile.
- **Privacy:** each review sends that batch of messages to Gemini. On the free tier Google may use API data to improve its products; enable billing to prevent that.

## Memory (inside jokes)

`data/memory.json` keeps, per chat:
- **Recent conversation:** the last 15 messages per chat, at most 6 hours old (`MEMORY_LINES`, `MEMORY_HOURS`). That's also all the chat history sent to Gemini with each reply. Older lines are deleted, including on startup when you shrink the window.
- **Stickers:** `data/stickers/` (see Stickers below)
- **Lore:** inside jokes, nicknames, running bits and who's beefing who. The bot saves these itself when something memorable happens (at most 2 per reply, never passwords, phone numbers or health stuff). You can add one with `!remember <joke>`, see them all with `!lore`, and admins can delete one with `!forget <number>`. Each chat keeps up to 80 entries; the oldest automatic ones are dropped first, while `!remember` entries are kept.

## !generate (quizzes, notes, slides, flashcards, exams, anything)

Makes a file and sends it back in the chat.

- **From a topic:** `!generate 20-question quiz on SQL joins as pdf`
- **From material:** send a PDF, PowerPoint (.pptx), Word (.docx), text file or picture with the caption `!generate summary notes as docx`, or reply to one someone sent. PDFs and pictures (including scanned slides) are read directly by the model; .pptx/.docx text is extracted first.
- **Kinds:** quiz (multiple choice, true/false and fill-in-the-blank, in whatever mix you ask for, e.g. "multiple choice and fill ins"; answer key with explanations on its own page), summary notes, slide deck, flashcards, exam-style questions with model answers and marking points, or anything else document-shaped ("a 2-week revision timetable", "a cheat sheet on…").
- **Formats:** `pdf` (default), `docx` / Word, `pptx` / PowerPoint (default for slides). Any kind works in any format, e.g. flashcards as PowerPoint, front then back on the next slide.
- **From a link:** put a link in the request: a Google Drive *file* link (shared as "anyone with the link"), a Google Docs/Slides link, or a direct link to a PDF/DOCX/PPTX, e.g. `!generate 20-question quiz on CPU scheduling pages 180-230 as pdf https://drive.google.com/file/d/...`. The bot reads the material and sends back only what it made. Only public internet addresses are fetched (never this computer or the local network); folder links get a hint to send the file link instead.
- **From a Drive folder:** send a Google Drive *folder* link (shared as "anyone with the link") and the bot opens every file in it, subfolders one level down, up to 15 files. Name weeks or lectures in the request (`!generate 50 mcqs on weeks 1-5 as pdf <folder link>`) and it uses only the files named for them ("Week 3", "Lecture 3/", "L03"…). It says which files it used and which it skipped.
- **Weeks from an outline:** with a course outline as the source, "weeks 1-5" means the topics the outline lists for those weeks: questions test the topics, not the outline.
- **Multiple choice:** "mcq", "multiple choice" or "objectives" always gives questions with options, even if the request says "exam".
- **Chapters:** `first 2 chapters`, `chapter 5`, `chapters 3-4`. The bot finds them from the PDF's bookmarks, or, if it has none, by reading the table of contents (one small extra request, cached for an hour), including the offset between printed and PDF page numbers.
- **Follow-ups:** if the bot asks which part of a big book, just reply `chapters 1 and 2` or `pages 27-128` (no command, no need to resend the link) within 15 minutes.
- **Page ranges:** `pages 180-230`, `pp. 40 to 55`, `page 12`. PDFs over 150 pages need a range (max 200 pages), which keeps a whole textbook from blowing the free-tier limits and gives better-focused results.
- `!gen` and `!make` work too. `!generate` alone shows examples.

How it works: each kind has its own strict output structure (a quiz question must come with options, the correct option and an explanation), the answer key is built from the questions so it can't drift, broken items are dropped, and a broken, runaway or busy result is retried once. Files are built with pdfkit, docx and pptxgenjs. PDFs use Arial (Windows) or DejaVu (Linux/Docker) so Twi letters (ɛ, ɔ) render. Limits: up to 60 MB downloaded, up to ~15 MB actually sent to the model (use a page range for big PDFs); old .ppt/.doc must be saved as .pptx/.docx/pdf first. One job per person at a time.

## !explain (tutor mode)

`!explain <topic or question>` switches out of the chat persona for one answer: a patient tutor that gives the core idea, a step-by-step build-up, a worked example, and a *key points* list, with no jokes, roasting or flirting. Reply to a message with `!explain` to explain that message, or send/reply to a picture (a question, slide, error screenshot) with `!explain`. Long explanations are split into a few WhatsApp messages. English by default; Pidgin or Twi if the request is written in it.

## Links & textbooks (free)

Out of the box, with no billing, the bot has a **free book finder** it calls on its own whenever someone wants a book:
- **OpenStax:** about 130 openly licensed university textbooks (calculus, physics, chemistry, statistics, biology, economics…), each with a free PDF
- **Open Library / Internet Archive:** public-domain books only

It sends the link, and the PDF itself as a WhatsApp file when one exists (e.g. Calculus Volume 1, 49.7 MB). When there's no legal free copy (e.g. CLRS), it says so and points to the library or a free alternative. Broad Internet Archive search is deliberately not used, because it's full of user-uploaded copies of copyrighted textbooks. Piracy sites are blocked everywhere.

**General links (sites, videos, docs) need Google Search**, which needs billing on the Google Cloud project behind your API key (new free-tier projects get no search quota). Set `GOOGLE_SEARCH=true` once billing is on. Until then the bot can name a well-known site it's sure of, but never invents URLs.

## Websites, looking things up, and the news

- **Links:** tag the bot with a link (or reply to a message that has one) and ask about it; it opens the page and answers from it. `!read <link or site> [question]` gives a full rundown, e.g. `!read ug.edu.gh when do admissions close` or `!read myjoyonline`. Only public sites are opened, never anything on the laptop or local network.
- **Looking things up:** when someone asks it something it isn't sure of (people, places, schools, prices, results, anything recent or niche), it searches by itself and answers from what it reads: Wikipedia and Google News always, and the whole web when `TAVILY_API_KEY` is set (free key at tavily.com, 1,000 searches a month). A looked-up answer uses 2-3 Gemini requests instead of 1. `WEB_SEARCH=false` turns it off.
- **News:** it reads Ghana and world headlines every 30 minutes (Google News, MyJoyOnline, Graphic Online, BBC) and knows today's date, so it can talk about what's happening. `!news`, `!news ghana`, `!news world`, `!news <topic>` list headlines (no Gemini request). It never posts news on its own. `NEWS=false` turns it off.

## Making images

`!image <what to draw>` (also `!draw`, `!imagine`), or just "evilramzy draw me ..." / "make an image of ...", sends a picture into the chat. Images are drawn by Flux on Cloudflare Workers AI's free daily allowance: set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (a token from the "Workers AI" template). Each request is first checked by Gemini, which writes the prompt and refuses nudity, realistic images of real people, fakes made to deceive, gore and hate. At most `IMAGE_DAILY_LIMIT` (default 100) images a day, and they count toward each person's rate limit. `IMAGE_GEN=false` turns it off.

## Stickers

The bot builds its own sticker stash:
- Every sticker sent in its groups or DMs is saved (once each, up to 400).
- In the background, the lighter model writes a short description of each one ("crying laughing skull, for when something is too funny"), about one every 20 seconds to stay inside free-tier limits.
- **Two steps:** the bot first writes its reply and, when a sticker would land, notes the reaction it wants (e.g. "side-eye, you're lying"). A second quick pass then reads the finished reply, the message it answers and that reaction, goes through **every** labelled sticker, and picks the best fit, or none if nothing fits well. That runs while the text is being sent, so it adds no delay. Roughly 1 in 5 replies get one.
- Stickers sent in a chat in the last 3 hours aren't reused there. Heavily used ones are flagged so fresher ones win, and person-specific stickers (like Apedo's) are only picked when that person or joke is actually in the conversation.
- **Hand-picking:** stickers an admin sends to the bot's DM are saved as favourites. They're described first, offered more often, and never evicted. The bot reacts 🔥 to confirm and doesn't chat back. (Your number must be in `ADMIN_NUMBERS` for this.)
- `!status` shows how many are saved and ready.
- **Label them yourself:** while the bot runs, open http://localhost:3939 on the same computer. You'll see every sticker with its number and label. Edit a label and Save (or Ctrl+Enter), or Delete ones you don't want. Changes apply instantly. Hand-written labels are marked "yours" and the bot treats those stickers as favourites. The page only answers on this computer (`ADMIN_PORT`, 0 = off).

## Voice notes
Send the bot a voice note (in a DM, or as a reply to one of its messages) and it listens and answers, in the language you spoke. Tag it while replying to someone else's voice note to ask about that one. `!transcribe` (or `!tr`) on a voice note writes it out word for word, with an English translation for Twi/Pidgin/Ga/Ewe and a short summary for long ones (lecture recordings up to 10 minutes). Voice notes nobody sent to the bot are never downloaded or sent to Google.

## Voice replies
Ask "evilramzy reply in a voice note" (or "voice note me", "talk to me") and the answer comes back as a real WhatsApp voice note, in a relaxed Ghanaian voice; send it a voice note and it answers with one too (`VOICE_BACK`). Uses Gemini's speech models on the same free key, plus **ffmpeg** on the laptop to make the voice-note format: `winget install Gyan.FFmpeg`. Without ffmpeg it just replies in text; `!status` says which.

## Quiz battles
`!quiz [number] [topic]` (e.g. `!quiz 10 networking`, or `!quiz` for a general mix): multiple-choice questions one at a time, 45 seconds each. Reply with the letter; first right answer gets the point, one try per person per question. `!leaderboard` (`!lb`) shows the week's points (it starts fresh every Monday). `!stopquiz` ends it (whoever started it, or an admin).

## Reminders
"evilramzy remind me to submit the assignment friday 6pm", or `!remind call mum in 2 hours`. The bot tags you in the same chat when it's time. `!reminders` lists yours, `!reminders cancel 2` (or `cancel all`) removes them. Up to 10 per person; they survive restarts (one that came due while the bot was off is sent late, up to 12 hours).

## GPA calculator (University of Ghana rules)
`!gpa A 3 B+ 3 C 2` works out a semester GPA: grade then credits, marks like `72` work too, and credits default to 3. You can also just ask: "evilramzy my cgpa is 3.2 after level 200, what do i need for first class?" or give each level's GPA ("l100 3.6, l200 3.3") for an exact answer. It replies with where you stand, the GPA you need every remaining semester for the class you want (or every class), and an example grade mix such as "4 A's + 2 B+'s out of 6 courses". It also tells you when a class is out of reach or already secured.

The model never does the maths itself. It hands the numbers to a calculator (`src/gpa.js`) built on the UG undergraduate regulations:
- Grades: A 80–100 = 4.0, B+ 75–79 = 3.5, B 70–74 = 3.0, C+ 65–69 = 2.5, C 60–64 = 2.0, D+ 55–59 = 1.5, D 50–54 = 1.0, E 45–49 = 0.5 (a fail), F = 0. X, Z and I count as 0, and AUDI isn't counted.
- The FGPA weights the level GPAs **1:1:2:2** for Levels 100–400 (Level 100 counts), so Level 300 and 400 count double.
- Classes: First 3.60+, Second Upper 3.00+, Second Lower 2.00+, Third 1.50+, Pass 1.00+.
- It assumes equal credits per semester and no resits. With only a CGPA, each finished semester is taken at that CGPA.

Nobody's grades are kept: nothing is saved or logged. It only uses what's in the current conversation, so in a new chat, give your numbers again.

## File library
Every document posted in a group (PDFs, slides, Word files, past questions; not photos or videos) is kept in `data/library/`, Steeze Smartbot's uploads included. It indexes each file by its name, its caption and what the sender said in the 3 minutes before posting (often "dcit 201 slides 👇"), and picks out course codes like `DCIT 201` / `ugrc110`.
- `!files` lists the latest, `!files dcit 201 slides` searches, and `!file 12` sends file 12.
- Ask for one in chat, tagged ("evilramzy send the ugrc 110 pq") or not ("anyone get the dcit 201 slides?"). When a file matches clearly it sends that file; when several fit it lists them. Untagged requests get an answer in any group not set to chaos 0. With no match the bot replies as usual.
- The same file posted twice is stored once. Executables (.exe, .apk, scripts…) are never kept.
- `!files delete 12`: whoever posted it, or an admin. `!library off` (admin) stops collecting in that group; the saved files stay.
- Limits: `LIBRARY_MB` (default 2048) across all groups, with the oldest files dropped first, and `LIBRARY_MAX_FILE_MB` (default 100) per file. `LIBRARY=false` turns it off everywhere. Files posted while the bot was offline aren't picked up.

## Stickers from pictures
Reply to a picture with `!sticker` or "make this a sticker" and it comes back as a WhatsApp sticker. With image-making on, `!sticker <idea>` draws one first.

## Live info and songs
`!cedi` gives today's rates (USD, EUR, GBP, NGN, CFA, CNY); `!cedi 50 usd` or `!cedi 1000 ghs eur` converts. Football is live and current by default: ask "did man u win?", "who scored for chelsea?", "when do the black stars play?", "epl table" and it checks right then (live score with the minute, latest result with scorers, assists, penalties and red cards, next fixture, league tables); a past day only if you name one. Nicknames work (man u, red devils, spurs, barca, the gunners, black stars, kotoko, phobians...). `!score [team or league]` does the same as a command. Data: ESPN's public scores (every major league and cup), with TheSportsDB for the Ghana Premier League. Betting: ask "predict arsenal vs real madrid", "give me a 100 odds slip", "3 safe picks for the epl", or `!tips [team / league / number / 100 odds / safe / risky]`. Prices are SportyBet Ghana's live odds (its public site data, no account) for the top 10 leagues (EPL, LaLiga, Serie A, Bundesliga, Ligue 1, Eredivisie, Liga Portugal, Championship, Super Lig, Belgian Pro League) and the Champions, Europa and Conference League. For each match it reads both teams' last five, the head-to-head, the table and injury headlines (ESPN + Google News), works out its own chances (a goals model blended with the market) and compares them with SportyBet's price. Markets: 1X2, 1UP, 2UP, double chance (and 1UP), over/under (match, each half, each team), GG/NG, European and asian handicaps, goal in both halves, clean sheets, win either half, goal range, teams to score, first goal; each priced from the model (a half-by-half goals grid, and every goal order for 1UP/2UP) blended with SportyBet's own probability. A target like "100 odds" gets as many selections as it takes, one per match, every one at least 80% likely ("100 odds 70%" or "90%" changes that), at most 4 of one market kind, choosing the picks that give up the least chance for the odds they add. Live (in-play) games go in a slip only when asked for ("include live games", `!tips 10 odds live`) and only where an admin allowed them with `!livebets on` (off by default; an admin's own requests always can); they use SportyBet's in-play probabilities and show the minute and score. Slips show just the matches, selections and total odds, sent whole as their own message. "book it" (or `!code`) queues the slip in `data/booking-queue.json` for a SportyBet booking code, made by hand in Chrome on the admin's side with `scripts/booking.mjs` (next / start / check / done / fail) and sent back through the outbox: code, total odds, any odds that moved. One at a time with a place in line; "cancel booking" (or `!code cancel`) stops it; requests nobody picks up expire and the chat is told. Estimates, not guarantees, and it says so. Ask in chat ("how much is the dollar today?", "did the black stars win?") and it uses the same live numbers. Rates: open.er-api.com (daily); football: TheSportsDB's free key. Dumsor and fuel prices come from look-ups.
`!song <lyrics or description>` finds a song, and so does "evilramzy what song is this?" (also on a voice note of someone singing or humming it). It looks the song up to confirm and says when it isn't sure. No downloads: links only if you ask, and only checked, official ones.

## Roast levels (per chat, `!roastmode`)

| Level | Name | Behaviour |
|---|---|---|
| 0 | off | No roasting or insults at all, even when asked or provoked; `!roast` is disabled |
| 1 | mild | Gentle, affectionate teasing; nothing that stings, no threats |
| 2 | normal | Default |
| 3 | savage | Goes hard on takes, choices, excuses and habits. Still never looks, and the other hard lines still apply |

Works in groups and DMs (each chat separately); `!roastmode` alone shows the current level. Default for new chats: `DEFAULT_ROAST` in `.env`.

## Chaos levels (per group, `!chaos 0-3`)

| Level | Butt-in chance / cooldown | Clap-backs at Steeze Smartbot |
|---|---|---|
| 0 Chilled | never (also no uninvited link drops) | never |
| 1 Mischievous | 2% / 45 min | 20%, max 2 per hour |
| 2 Troublemaker | 5% / 20 min | 40%, max 3 per hour |
| 3 Unhinged | 10% / 8 min | 70%, max 5 per hour |

The hourly cap matters. Steeze Smartbot answers anything that replies to it, so without a cap the two bots would argue forever and burn both API budgets.

## Commands (prefix `!`, so `/help` doesn't trigger both bots)

You don't need any of these to talk to it.

Everyone: `!help`, `!explain`, `!generate`, `!gpa`, `!files`, `!file <n>`, `!library`, `!style`, `!learn me off/on`, `!roast` (reply to someone), `!read`, `!news`, `!image`, `!find`, `!book`, `!remember`, `!lore`, `!lessons`, `!spicy on/off`, `!flirt on/off`, `!optout` / `!optin` (being roasted), `!id`, `!whois`
Admins: `!unlearn <n>`, `!library on/off`, `!files delete <n>` (any file), `!chaos 0-3`, `!roastmode 0-3`, `!learn on/off/reset`, `!spicymode on/off`, `!forget <n>`, `!intro`, `!off`, `!on`, `!mute`, `!unmute`, `!status`

## Setup

1. Use a **spare WhatsApp number**. Baileys is unofficial, so the number can get banned.
2. `cp .env.example .env`, then fill in `GEMINI_API_KEY` (free at aistudio.google.com) and `ADMIN_NUMBERS`. WhatsApp often shows you to the bot under an internal ID (LID) instead of your number, so DM the bot `!id` and add every ID it lists to `ADMIN_NUMBERS` too. The default model is `gemini-3.5-flash-lite` (~1.5 s per reply). `gemini-3.5-flash` is the backup: when one model is slow (over 5 s) or failing, the other is asked too and the first answer wins, and the slow one goes second for the next couple of minutes.
3. `npm install && npm start`, then scan the QR in the terminal from the bot phone (Linked devices).
4. Give the bot's WhatsApp account a normal name and profile picture; that does a lot for the "real person" effect.
5. Add it to your group. Reply to one of Steeze Smartbot's messages with `!whois`, put the digits in `NEMESIS_NUMBERS`, and restart.

With Docker: `docker build -t evilramzy . && docker run -it --env-file .env -v evilramzy_data:/data evilramzy`

`npm test` runs the logic tests (no network needed).

## Keeping it running on a Windows laptop

The bot only works while the laptop is **on, awake and online** (Wi-Fi or hotspot). It needs the internet the whole time to reach WhatsApp and Gemini. When the connection drops it reconnects by itself, but messages sent while it was offline get no reply. The bot's phone doesn't need to stay online, but it must connect at least once every ~14 days or WhatsApp unlinks the bot.

1. **Link once by hand:** `npm start`, scan the QR from WhatsApp Business (⋮ → Linked devices → Link a device), wait for `whatsapp connected`, then Ctrl+C.
2. **Install autostart:**
   ```
   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
   ```
   It now starts hidden whenever you log in to Windows, and restarts itself within ~10 seconds if it crashes or starts without internet.
3. **Keep the laptop awake:** sleep off while plugged in, and closing the lid set to "Do nothing" (Control Panel → Power Options → *Choose what closing the lid does*).

| Script (`scripts\`) | What it does |
|---|---|
| `bot-status.ps1` | Is it running? Plus the last log lines |
| `stop-bot.ps1` | Stop it (it comes back at next login) |
| `uninstall-autostart.ps1` | Stop it and remove autostart |

Logs are in `data\logs\bot.log`. Only one copy can run per WhatsApp login. A second one (e.g. a manual `npm start` while autostart is running) exits immediately instead of fighting the first, so run `stop-bot.ps1` before running it by hand.
