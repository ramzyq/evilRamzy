# evilRamzy 😈

A WhatsApp group member who happens to be a bot. It roasts, flirts (18+ by default), jokes, finds links and textbooks, remembers inside jokes, and texts like a person: lowercase, short bursts, reactions, typos-allowed energy. It speaks English, Ghanaian Pidgin and Twi, matching however you talk to it. It's the sworn enemy of **AssignmentDey**.

## How it behaves

| Situation | What happens |
|---|---|
| You type its name ("evilRamzy" or "evilramzy", any case), @mention it, or reply to one of its messages | It answers in whatever mood fits: roast, flirt, joke, or rude-but-correct help |
| You send it a picture or sticker, or reply to one and tag it | It actually looks at it: roasts the fit, laughs at the meme, matches the sticker energy, or reads a screenshot of code / an error / a question and answers it |
| Someone posts a meme or pic in the group | It reacts uninvited more often than to text (3× the usual butt-in chance) |
| You DM it | It chats privately (turn off with `DM_ENABLED=false`) |
| You ask it casually for a link, PDF, textbook, video… | It searches Google and sends real links. If one is a PDF (under 25 MB), it sends the file itself. No command needed. |
| Someone asks the *group* "anyone get the slides?" | It often jumps in with the link, even untagged |
| Normal group chatter | Sometimes it butts in uninvited. When it has nothing funny to say, it stays quiet. |
| AssignmentDey posts | Sometimes it claps back, mocks the reply, or gives "the real answer". It never changes AssignmentDey's deadlines or class times. |
| Someone is genuinely upset | It drops the act and is kind |

## Texting like a person

- Lowercase by default, with capitals only for effect or where needed (course codes, acronyms)
- Short texts (usually 2–12 words), sometimes split across 2–3 separate messages, never paragraphs in banter. Real explanations stay tight and get split up too.
- Sometimes it only reacts with an emoji
- Read ticks, then a pause, then a "typing…" time that matches the message length
- Quote-replies sometimes in groups, rarely in DMs
- No assistant phrases ("great question", "i hope this helps"), no em dashes, no bullet-point answers to banter

It never brings up being a bot. If someone *sincerely* asks whether it's a bot, it admits it in character instead of claiming to be human.

## 18+ and flirting (on by default)

Everyone gets flirting and 18+ banter by default. Each person can switch it off for themselves only:
- `!spicy off`: nothing sexual with you (`!spicy on` to undo)
- `!flirt off`: no flirting with you at all (`!flirt on` to undo)

Everyone else keeps getting it. If someone says stop or seems uncomfortable, it backs off with them. Admins can turn 18+ off for a whole group with `!spicymode off`. It's raunchy and suggestive, not graphic: Google's Gemini terms ban sexually explicit output, and Google filters it regardless of settings.

## Memory (inside jokes)

`data/memory.json` keeps, per chat:
- **Recent conversation:** the last 40 lines (up to 48h), so a restart doesn't lose context
- **Lore:** inside jokes, nicknames, running bits and who's beefing who. The bot saves these itself when something memorable happens (at most 2 per reply, never passwords, phone numbers or health stuff). You can add one with `!remember <joke>`, see them all with `!lore`, and admins can delete one with `!forget <number>`. Each chat keeps up to 80 entries; the oldest automatic ones are dropped first, while `!remember` entries are kept.

## Links & textbooks

Search uses Gemini's built-in Google Search, so links come from real search results, not the model's memory. For books it goes for legal free copies first: OpenStax, LibreTexts, Open Textbook Library, MIT OCW, Internet Archive, Gutenberg, arXiv, and author or university pages. Links to piracy sites (LibGen, Z-Library, Anna's Archive, PDF Drive, Sci-Hub…) are removed from the results, from the bot's own text, and after following redirects for PDF downloads.

**Search needs billing.** New free-tier Google projects get no Google Search allowance (search requests fail with a 429 while normal chat works). Without it, the bot still answers link requests, but without links: it names a site it's sure of (like openstax.org) or says it can't look it up right now, and never invents URLs. To get real links, enable billing on the Google Cloud project behind your API key.

## Chaos levels (per group, `!chaos 0-3`)

| Level | Butt-in chance / cooldown | Clap-backs at AssignmentDey |
|---|---|---|
| 0 Chilled | never (also no uninvited link drops) | never |
| 1 Mischievous | 2% / 45 min | 20%, max 2 per hour |
| 2 Troublemaker | 5% / 20 min | 40%, max 3 per hour |
| 3 Unhinged | 10% / 8 min | 70%, max 5 per hour |

The hourly cap matters. AssignmentDey answers anything that replies to it, so without a cap the two bots would argue forever and burn both API budgets.

## Commands (prefix `!`, so `/help` doesn't trigger both bots)

You don't need any of these to talk to it.

Everyone: `!help`, `!roast` (reply to someone), `!find`, `!book`, `!remember`, `!lore`, `!spicy on/off`, `!flirt on/off`, `!optout` / `!optin` (being roasted), `!id`, `!whois`
Admins: `!chaos 0-3`, `!spicymode on/off`, `!forget <n>`, `!off`, `!on`, `!mute`, `!unmute`, `!status`

## Setup

1. Use a **spare WhatsApp number**. Baileys is unofficial, so the number can get banned.
2. `cp .env.example .env`, then fill in `GEMINI_API_KEY` (free at aistudio.google.com) and `ADMIN_NUMBERS`. The default model is `gemini-3.5-flash`, falling back to `gemini-3.5-flash-lite` when it's overloaded or rate-limited.
3. `npm install && npm start`, then scan the QR in the terminal from the bot phone (Linked devices).
4. Give the bot's WhatsApp account a normal name and profile picture; that does a lot for the "real person" effect.
5. Add it to your group. Reply to one of AssignmentDey's messages with `!whois`, put the digits in `NEMESIS_NUMBERS`, and restart.

With Docker: `docker build -t evilramzy . && docker run -it --env-file .env -v evilramzy_data:/data evilramzy`

`npm test` runs the logic tests (no network needed).
