<p align="center">
  <img src="docs/readme/siggy-btc.png" alt="Siggy in the Bang The Cry! jersey" width="520">
</p>

<h1 align="center">Siggy</h1>

<p align="center">
  A Discord bot for friend groups: split bills, chase who still owes, and answer the chat with GIFs.<br>
  Home server: <b>Bang The Cry!</b>
</p>

<p align="center">
  <img src="docs/readme/siggy-tf.gif" width="140" alt="5k tolong tf">
  <img src="docs/readme/siggy-lunas.gif" width="140" alt="udah gw lunasin">
  <img src="docs/readme/siggy-kek-keong.gif" width="140" alt="kek keong">
  <img src="docs/readme/siggy-monyet.gif" width="140" alt="kek monyet">
</p>

> Siggy no longer chats. Discord did not approve the privileged intents a chat bot needs, so the bot runs
> with `PRIVILEGED_INTENTS=off`, and the AI chat, the Ritual community features and the old web pages
> were removed. Everything below works without those intents.

## What Siggy does now

### 1. Split bills (invoices)

Someone pays for the group, Siggy tracks who owes what until everyone has paid.

| Command | What it does |
|---|---|
| `/invoice-create` | Make a bill and split it between people (mention them or type names) |
| `/bayar` | See your own unpaid bills and claim a payment |
| `/invoice-owe` | Who still owes you, and how much |
| `/invoice-recap` | Recap of bills you made |
| `/invoice-search` | Find a bill by name or period |
| `/invoice-analytics` | Spending and debt numbers for a period |
| `/invoice-delete` | Delete one of your bills |
| `/invoice-merge` | Treat two spellings of a name as the same person |
| `/invoice-link` | Link a typed name to your Discord account |
| `/payment-set` | Set where people should transfer to (bank, e-wallet) |
| `/invoice-refresh` | Redraw all bill messages |
| `/invoice-remind` | DM every debtor a reminder now |

How a payment gets confirmed:

- The payer sends a transfer screenshot to Siggy by DM. Siggy forwards it to the person who made the bill,
  who picks the bill and taps **Confirm & Lunasi**. A random picture can never mark a bill paid on its own.
- When the bill is settled Siggy posts the server sticker **"siggy utang lunas"** (falls back to the image below).
- Bills are also on the web: [invoice.decka.my.id/invoice](https://invoice.decka.my.id/invoice), login with Discord.

<p align="center"><img src="discord-bot/assets/payment-confirmed.png" width="300" alt="Wokee dana masuk boskyuh"></p>

### 2. Scheduled posts

| When (WIB) | What |
|---|---|
| Sunday 20:00 | DM reminder to everyone with an unpaid bill |
| 1st of the month, 12:00 | **Hari Pembalasan**: GIF and a tag for every debtor in the invoice channel |
| Friday 11:55 | **Jumatan** reminder, a different Siggy GIF each week |
| Mon to Thu and Sat, 11:00 | Daily image post in one channel |

<p align="center">
  <img src="discord-bot/assets/hari-pembalasan/31.gif" width="240" alt="Hari Pembalasan">
  <img src="discord-bot/assets/jumatan/01-keris.gif" width="240" alt="Jumatan">
</p>

### 3. Replies to words in chat

These work through Discord AutoMod keyword rules, so they do not need the Message Content intent.
Half the time the reply is a GIF instead of text.

| Someone types | Siggy replies | GIFs |
|---|---|---|
| thanks, ty, makasih, arigato... (many languages) | kek keong 🐌 | `assets/kek-keong` |
| bokur... | kek monyet 🐒 | `assets/kek-monyet` |
| ok, oke, approve, setuju, mantap, gaskeun... | kek anjing laut 🦭 | `assets/tepuk-tangan` |
| babu, beliin... | kek babu 🧹 | `assets/babu` |
| scrutinize... | -1 laut 🌊 | `assets/scrutinize` |
| the fool | always the GIF | `assets/the-fool` |

The word list lives in [`discord-bot/utils/thanks-words.json`](discord-bot/utils/thanks-words.json). Admins are skipped
by AutoMod, so they only get a reply when they mention Siggy.

<table>
  <tr>
    <td align="center"><img src="discord-bot/assets/kek-keong/kek-keong.gif" width="180"><br>kek keong</td>
    <td align="center"><img src="discord-bot/assets/kek-monyet/pisang.gif" width="180"><br>kek monyet</td>
    <td align="center"><img src="discord-bot/assets/tepuk-tangan/cymbal.gif" width="180"><br>tepuk tangan</td>
  </tr>
  <tr>
    <td align="center"><img src="discord-bot/assets/babu/kek-babu.gif" width="180"><br>kek babu</td>
    <td align="center"><img src="discord-bot/assets/scrutinize/laut-surut.gif" width="180"><br>scrutinize</td>
    <td align="center"><img src="discord-bot/assets/kek-keong/selfie.gif" width="180"><br>kek keong (selfie)</td>
  </tr>
</table>

### 4. GIF collection

In #siggy-spam, 1 in 10 replies drops a GIF as a card. Each GIF counts once, the collection resets every month,
and last month's winner can't win again. `/koleksi` shows this month's cards per category
(kek keong, kek monyet, tepuk tangan).

### 5. Other commands

| Command | What it does |
|---|---|
| `/mood` | Post how you feel today with a picture (Great, Good, Normal, Bad, Awful, Umazing, Down, Up) |
| `/koleksi` | This month's GIF cards |
| `/help` | Command list |

### 6. Owner-only finance

A private finance tracker for the bot owner (bank emails, statements, and the page at `/invoice/keuangan`).
It only answers the owner and other users never see it.

## Running it

Two processes on one VPS:

- **Bot**: `discord-bot/vps-server.cjs` (Node 24, discord.js 14), run with PM2 from the repo root.
- **Web**: Next.js app with only the `/invoice` pages (member, admin, keuangan), in a Docker container.

Both read and write the same JSON files in `discord-bot/data/`, always through `updateDB()` and the lock in
`discord-bot/utils/file-lock.cjs`.

```bash
npm install
npm run bot      # Discord bot
npm run dev      # web, http://localhost:3000/invoice
```

Settings: [`discord-bot/.env.example`](discord-bot/.env.example). Pushing to `main` deploys the web app through
GitHub Actions ([`deploy-siggy-web.yml`](.github/workflows/deploy-siggy-web.yml)). The bot is updated with
`git pull` and `pm2 restart siggy` on the VPS.

## Layout

```
discord-bot/
  vps-server.cjs        bot entry: commands, crons, AutoMod replies, internal HTTP API
  commands/             invoice-simple.cjs, payment.cjs
  lib/                  finance tracker (bca-*), interaction guard
  utils/                invoice-db, payment-db, file-lock, gif-collection, reminders, thanks-words.json
  assets/               every GIF and image Siggy posts
  test/                 finance tests (npm run test:finance)
app/invoice/            web: member page, admin, keuangan
app/api/finance/        web: myBCA sync endpoints
lib/                    myBCA sync proxy used by the web
scripts/                deploy scripts, monthly invoice recap, dry runs
docs/readme/            images used in this README
```
