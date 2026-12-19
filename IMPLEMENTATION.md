# SMS Blast System: What's Implemented

*Created by Franzelle · Summary as of December 2026*

A text/SMS blast system that sends messages from the **SIM cards in Android phones** and is managed from a **website**. Every message on the phone (sent or received, including ones typed in the phone's own Messages app) also appears on the website.

> 🟢 **New here?** Read **"Start here: the easy guide"** first. It explains everything with pictures and simple words.
> 🔧 **Technical person?** Skip to **section 1**.

---

## 📖 Contents

- [Start here: the easy guide](#-start-here-the-easy-guide)
  - [The big idea in one picture](#-the-big-idea-in-one-picture)
  - [The 3 parts (like a restaurant)](#-the-3-parts-like-a-restaurant)
  - [What happens when you send a blast](#-what-happens-when-you-send-a-blast)
  - [What happens when someone replies](#-what-happens-when-someone-replies)
  - [Who can log in and what they see](#-who-can-log-in-and-what-they-see)
  - [Tour of the website pages](#-tour-of-the-website-pages)
  - [Tour of the phone app](#-tour-of-the-phone-app)
  - [What the message statuses mean](#-what-the-message-statuses-mean)
  - [First-time setup checklist](#-first-time-setup-checklist)
  - [Daily use: sending a blast step by step](#-daily-use-sending-a-blast-step-by-step)
  - [Something is wrong? Quick fixes](#-something-is-wrong-quick-fixes)
  - [Word list](#-word-list-glossary)
- Technical details: sections 1 to 8

---

# 🟢 Start here: the easy guide

## 🖼 The big idea in one picture

You type a message **once** on a website. A normal Android phone with a SIM card **sends it to hundreds of people**, one by one, like a person texting really fast.

```
   👩‍💻 YOU                        🌐 WEBSITE                       📱 ANDROID PHONE                 👥 RECIPIENTS
 (any computer)                  (on the internet)                 (with a SIM card)

 ┌────────────┐   1. write     ┌──────────────┐   2. phone     ┌──────────────────┐   3. sends    ┌──────────┐
 │ "Hi {name},│ ─────────────► │  Saves the   │ ◄───────────── │ SMS Blast Gateway│ ────────────► │ 0917...  │
 │  enrollment│    message     │  message +   │   asks "any    │       app        │   normal SMS  │ 0918...  │
 │  is open!" │                │  the list    │   texts for    │                  │   from its    │ 0920...  │
 └────────────┘                └──────────────┘   me?" ──────► └──────────────────┘   own SIM     └──────────┘
       ▲                              ▲              gets the list        │                            │
       │                              │                                   │                            │
       │       5. you see the         │    4. phone reports back:         │                            │
       └────── report & replies ──────┴──── "sent ✅ / failed ❌ /  ◄───────┘ ◄──── replies come back ────┘
                                             delivered 📬 / new reply 💬"
```

**In short:** website = the **boss**, phone = the **worker**, SIM card = the worker's **mouth**.

---

## 🍽 The 3 parts (like a restaurant)

| Part | Restaurant version | What it really does |
|---|---|---|
| 🌐 **Website** | The **counter** where you place your order | Where you write messages, pick recipients and read reports. Open it in any browser. |
| 🗄 **Database** (Supabase) | The **order notebook** in the kitchen | Remembers everything: contacts, messages, logins, reports. You never open it directly. |
| 📱 **Phone app** (SMS Blast Gateway) | The **cook** who actually makes the food | Picks up the "orders" (texts to send) and sends them with the SIM card. |

```mermaid
flowchart LR
    A["👩‍💻 You<br/>(browser)"] -->|"write & send blast"| B["🌐 Website<br/>(Vercel)"]
    B <-->|"saves / reads"| C[("🗄 Database<br/>(Supabase)")]
    D["📱 Phone app<br/>(SIM 1 / SIM 2)"] -->|"every few seconds:<br/>'any texts for me?'"| B
    B -->|"here are the texts"| D
    D -->|"📤 SMS"| E["👥 Recipients"]
    E -->|"💬 replies"| D
    D -->|"results + replies"| B
```

> 💡 **Why does the phone ask the website, instead of the website telling the phone?**
> Phones on mobile data can't be "called" from the internet. So the phone **knocks on the website's door** every 3 to 10 seconds and asks "anything for me?". That's why the phone only needs internet, not a special setup.

---

## 📤 What happens when you send a blast

```mermaid
sequenceDiagram
    autonumber
    actor You as 👩‍💻 You
    participant W as 🌐 Website
    participant P as 📱 Phone
    actor R as 👥 Recipient
    You->>W: Write message, choose group, click "Send"
    W->>W: Makes 1 text per person, status ⏳ Waiting
    loop every few seconds
        P->>W: "Any texts for me?"
        W-->>P: "Yes, send these" (one at a time, with a delay)
        P->>R: 📤 SMS from the phone's SIM
        P->>W: "Sent ✅" or "Failed ❌ (reason)"
        R-->>P: (carrier says) "Delivered 📬"
        P->>W: "Delivered 📬"
    end
    You->>W: Open the blast report
    W-->>You: Totals, progress bar, list of every person
```

The same thing as simple steps:

```
 ① You click SEND
        │
        ▼
 ② Website makes one text for each person ──► all marked ⏳ Waiting
        │
        ▼
 ③ Phone checks in ──► takes the next text
        │
        ▼
 ④ Phone sends it with its SIM ──► waits a few seconds (the "delay")
        │
        ▼
 ⑤ Phone tells the website: ✅ Sent  or  ❌ Failed
        │
        ▼
 ⑥ Repeat ③ to ⑤ until everyone got it, or the daily limit is reached
        │
        ▼
 ⑦ If the daily limit is reached ──► the rest wait until midnight 🌙 and continue tomorrow
```

> 💡 **Why a delay between texts?** Sending too fast looks like spam to Globe/Smart, and they may block the SIM. The delay (8 seconds by default) makes it look like normal texting.

---

## 💬 What happens when someone replies

```
  👤 Recipient replies "Interested po!"
            │
            ▼
  📱 Phone receives the SMS (like any normal text)
            │
            ▼  the app notices the new message
  🌐 Website gets a copy within seconds
            │
            ├──► 💬 Shows in CONVERSATIONS (with a red unread badge)
            │
            └──► 📊 Shows in the BLAST REPORT under "Replied", next to that person
```

You can **reply from the website**, and the phone sends it for you. Your reply skips the line and goes **before** any blast texts that are waiting.

> 💡 Texts you type **directly on the phone** in its normal Messages app also show up on the website. The website is a **mirror** of the phone's messages.

---

## 🔑 Who can log in and what they see

```
                         ┌─────────────────────────────┐
                         │       👑 ADMIN account       │
                         │  sees EVERYTHING, all SIMs   │
                         │  adds phones, creates logins │
                         └──────────────┬──────────────┘
                                        │ creates
                ┌───────────────────────┼───────────────────────┐
                ▼                       ▼                       ▼
     ┌────────────────────┐  ┌────────────────────┐  ┌────────────────────┐
     │ 📱 Login 09171111111│  │ 📱 Login 09182222222│  │ 📱 Login 09203333333│
     │ (Phone A, SIM 1)   │  │ (Phone A, SIM 2)   │  │ (Phone B, SIM 1)   │
     │ sees ONLY its own  │  │ sees ONLY its own  │  │ sees ONLY its own  │
     │ texts & blasts     │  │ texts & blasts     │  │ texts & blasts     │
     └────────────────────┘  └────────────────────┘  └────────────────────┘
```

- **Admin** is the manager: one account, sees all numbers.
- **Line login** = one login per SIM number. The **username is the phone number**. Good for staff who should handle only one number.
- A phone with **2 SIMs** can have **2 separate logins**.

---

## 🧭 Tour of the website pages

*(Simplified drawing: the real screen looks a bit different.)*

```
┌──────────────────────────────────────────────────────────────────────────┐
│  SMS Blast        [ Line: 09171111111 ▼ ]                  👤 Logout     │
├───────────────┬──────────────────────────────────────────────────────────┤
│ 💬 Conversations│                                                        │
│ ✉️  New blast    │          (the page you clicked shows here)            │
│ 📊 Blasts       │                                                        │
│ 👥 Contacts     │                                                        │
│ ─────────────  │                                                        │
│ 📱 Phones &     │  ◄── admin only                                       │
│    logins      │                                                        │
│ ⚙️  Settings    │  ◄── admin only                                       │
├───────────────┴──────────────────────────────────────────────────────────┤
│                         Created by Franzelle                             │
└──────────────────────────────────────────────────────────────────────────┘
```

| Page | Think of it as… | What you do there |
|---|---|---|
| 💬 **Conversations** | Your phone's **Messages app**, but on a computer | Read all chats of the SIM, search, reply, retry failed texts |
| ✉️ **New blast** | Writing **one text to many people** | Pick recipients ➜ write message ➜ Preview ➜ Send now or Schedule |
| 📊 **Blasts** | The **report card** of each blast | See sent / failed / delivered / replied, pause, cancel, retry, download CSV |
| 👥 **Contacts** | Your **phonebook** with folders (groups) | Add people, import Excel/CSV, put them into groups |
| 📱 **Phones & logins** *(admin)* | The **staff list** | Add a phone (get its token), see if it's online, create logins, set limits |
| ⚙️ **Settings** *(admin)* | Basic **preferences** | Country code (63 for the Philippines) |

### ✨ Personalization (the `{name}` trick)

```
 You write:      Hi {name}! Your class starts on {date}.
                        │                │
                        ▼                ▼
 Contact list:   name = Ana        date = Jan 6
                 name = Ben        date = Jan 8

 Ana receives:   Hi Ana! Your class starts on Jan 6.
 Ben receives:   Hi Ben! Your class starts on Jan 8.
```

- Any column in your Excel file can be used: `{course}`, `{balance}`, `{section}` and so on.
- No name for someone? Write `{name|there}` and they get "Hi there!".

### 📏 The SMS counter

The New blast page counts characters for you. **1 SMS = 160 characters**. If you use emojis or special symbols, it drops to **70**. Longer messages are split into parts, and **each part costs load**. Keep it short! ✂️

---

## 📱 Tour of the phone app

*(Simplified drawing: the real screen looks a bit different.)*

```
┌──────────────────────────────────┐
│  SMS Blast Gateway               │
│                                  │
│  Server URL                      │
│  [ https://your-website.app    ] │ ◄── the website address (nothing after .app)
│                                  │
│  Device token                    │
│  [ ●●●●●●●●●●●●●●●●            ] │ ◄── copied from Phones & logins on the website
│                                  │
│  [ SAVE & START ]  [ STOP ]      │ ◄── START = the phone begins working
│                                  │
│  Setup checklist                 │
│   ✅ SMS permission              │
│   ✅ Phone permission            │ ◄── everything should be ✅
│   ✅ Notifications               │     tap "Fix" next to any ❌
│   ❌ Battery: Unrestricted [Fix] │
│   ⚪ Auto-start          [Open]  │
│                                  │
│  Status: 🟢 Connected · SIM 1, 2 │
│  [ FULL RESYNC ]                 │ ◄── re-uploads ALL old texts to the website
└──────────────────────────────────┘
```

**What the app does, in plain words:**

1. 🔁 Every few seconds it asks the website "any texts to send?"
2. 📤 It sends them using the **SIM you chose** (SIM 1 or SIM 2).
3. 📨 It tells the website whether each one was **sent**, **failed** or **delivered**.
4. 🪞 It copies **every** text on the phone to the website, old and new.
5. 🔋 It keeps running **in the background**. You can use the phone normally; you'll see a small notification. It even restarts itself after the phone reboots.

> ⚠️ **Don't** force-stop the app or let a "phone cleaner" app kill it, or it stops sending.

### 🧰 The two helper scripts (in the `phone-scripts` folder)

Android hides some permissions from apps that aren't from the Play Store. These scripts turn them all on **from a Windows PC**, so you don't have to dig through settings.

```
   💻 Windows PC                         📱 Android phone
 ┌───────────────────┐   USB cable    ┌──────────────────┐
 │ double-click      │ ═════════════► │ ✅ app installed │
 │ install-sms-      │   or Wi-Fi     │ ✅ SMS allowed   │
 │ gateway.bat       │   debugging    │ ✅ runs in back- │
 └───────────────────┘                │    ground        │
                                      │ ✅ texting limit │
                                      │    raised        │
                                      └──────────────────┘
```

| Script | Use it when… |
|---|---|
| `install-sms-gateway.bat` | Setting up a **new phone**, or **updating** the app. Does everything. |
| `grant-sms-permissions.bat` | The app is **already installed** but permissions are missing. |

**Before running them:** on the phone, turn on **Developer options ➜ USB debugging**, plug it into the PC, and tap **Allow** when the phone asks. The PC needs Android Studio's "Platform-Tools" installed.

---

## 🚦 What the message statuses mean

| Status | Meaning | Like… |
|---|---|---|
| ⏳ **Waiting** (queued) | In line, not sent yet | Waiting in a queue at the bank |
| 📤 **Sending** | The phone took it and is sending now | At the counter |
| ✅ **Sent** | Left the phone successfully | Letter dropped in the mailbox |
| 📬 **Delivered** | The carrier confirmed it reached the recipient's phone | Letter received |
| ❌ **Failed** | Didn't go out (no load, no signal, blocked…) | Letter returned |
| 🚫 **Cancelled** | You stopped the blast before it was sent | Order cancelled |
| 💬 **Replied** | The person texted back after the blast | They wrote back! |

> 💡 **Sent but never "Delivered"?** That's often normal. Some networks don't send delivery reports, so "Sent" is usually good enough.

---

## ✅ First-time setup checklist

```
 1. 🌐 Open the website ──► create the ADMIN account (first visit only)
          │
          ▼
 2. ⚙️  Settings ──► country code = 63
          │
          ▼
 3. 📱 Phones & logins ──► "Add phone" ──► copy the TOKEN
          │
          ▼
 4. 📲 Install the app on the Android phone (use install-sms-gateway.bat)
          │
          ▼
 5. In the app: paste the website address + token ──► SAVE & START
          │
          ▼
 6. Back on the website: the phone shows 🟢 Online and its SIM cards appear
          │
          ▼
 7. Create a LOGIN for each SIM (phone number + password + daily limit)
          │
          ▼
 8. 👥 Contacts ──► import your Excel/CSV list into a group
          │
          ▼
 9. 🎉 Ready to send your first blast!
```

---

## 🚀 Daily use: sending a blast step by step

```
 ✉️ New blast
   │
   ├─ 1. Choose WHO ──────► 👥 a group   /  📋 paste numbers  /  📄 upload Excel/CSV
   │
   ├─ 2. Write WHAT ──────► "Hi {name}, ..."   (watch the SMS counter 📏)
   │
   ├─ 3. Click PREVIEW ───► check: how many people, bad numbers skipped, sample texts
   │
   ├─ 4. Choose WHEN ─────► 🚀 Send now   or   🗓 Schedule (date & time)
   │
   └─ 5. Watch it go ─────► 📊 Blasts ➜ open it ➜ progress bar fills up
```

**Tips for good results** 🌟
- Test first: send to **your own number** before the real list.
- Keep the **delay** at 8 seconds or more and a **daily limit** of about 200 to 500 per SIM.
- Make sure the SIM has **load or an unli-text promo** 💳.
- Keep the phone **charged** 🔌 and **connected to the internet** 📶.
- Only text people who **agreed** to receive messages (Data Privacy Act).

---

## 🛠 Something is wrong? Quick fixes

```
 Texts stuck at ⏳ Waiting?
   │
   ├─ Is the phone 🔴 Offline on "Phones & logins"?
   │     └─► Open the app ➜ SAVE & START. Check the phone's internet.
   │
   ├─ Is the line PAUSED, or the daily limit reached (e.g. 200/200)?
   │     └─► Wait until midnight 🌙, or raise the limit in "Phones & logins".
   │
   └─ Is the blast PAUSED or SCHEDULED for later?
         └─► Open the blast ➜ Resume.
```

| Problem | Most likely cause | Fix |
|---|---|---|
| ❌ **Error 111 / Generic failure** | No load, expired promo, no signal, or the carrier blocked the SIM | Load the SIM, check the signal, send slower |
| ❌ **"Sending limit exceeded"** | Android's built-in limit of 30 texts per 30 minutes | Run `install-sms-gateway.bat` again. On Xiaomi: SMS permission ➜ **Always allow** |
| 📵 App says **"permission denied"** | Android blocked the SMS permission | Run `grant-sms-permissions.bat`, or App info ➜ ⋮ ➜ Allow restricted settings |
| 🛡 **"App blocked to protect your device"** | Google Play Protect | Install with `install-sms-gateway.bat` (USB) instead |
| 🧾 App shows **`<!DOCTYPE…`** error | Wrong website address in the app | Remove anything after `.app` (like `/#/admin`) |
| 🔴 Phone keeps going **Offline** | The phone killed the app to save battery | Checklist ➜ Battery **Unrestricted** + Auto-start **on** |
| 📭 Old texts missing on the website | The phone was connected to a different website/database | Tap **FULL RESYNC** in the app |

---

## 📚 Word list (glossary)

| Word | Simple meaning |
|---|---|
| **Blast** | One message sent to many people at once |
| **Line** | One SIM number in the system (has its own login) |
| **Gateway** | The phone app that turns website messages into real SMS |
| **Token** | A secret password that connects one phone to the website. Don't share it! 🔒 |
| **Queue** | The waiting line of texts not sent yet |
| **Delay / throttling** | The pause between texts so the SIM doesn't get blocked |
| **Daily limit** | Max texts per SIM per day. Resets at midnight (Philippine time) |
| **Sync / resync** | Copying the phone's texts to the website |
| **Vercel** | The company that hosts (runs) the website for free |
| **Supabase** | The company that stores the database for free |
| **Deploy** | Putting a new version of the website online |
| **Repo (GitHub)** | The online folder where the source code is kept |
| **USB debugging** | A phone setting that lets a PC control it with a cable (needed for the scripts) |
| **CSV** | A simple spreadsheet file; Excel can save as CSV |

---

# 🔧 Technical details

## 1. System overview

```
 ┌───────────────────────────────┐        HTTPS          ┌──────────────────────────────┐
 │  Website (Node.js)            │ ◄──────────────────── │  Android phone(s)            │
 │  • Vercel (live)  or  your PC │   phone checks in     │  "SMS Blast Gateway" app     │
 │  • Database: Supabase (live)  │   every 3–10 s, sends │  SIM 1 / SIM 2               │
 │    or SQLite file (PC)        │   texts, uploads SMS  │                              │
 └───────────────────────────────┘                       └──────────────────────────────┘
```

| Part | Technology | Location |
|---|---|---|
| Website + API | Node.js 22+ (`server.js`, `db.js`), plain HTML/CSS/JS front end | `server/` |
| Live hosting | Vercel (Hobby plan), function region **Singapore (sin1)** | `sms-blast-sand.vercel.app` |
| Live database | **Supabase** (PostgreSQL), free plan, Singapore: `sms-blast-db` | Connected through Vercel (`POSTGRES_URL`) |
| PC database | **SQLite** file (Node's built-in `node:sqlite`) | `server/data/smsblast.db` |
| Phone app | Kotlin Android app, no extra libraries | `android/` |
| Source code | GitHub repo `franz-neil/SMS-Blast` (**private**) | Deployed to Vercel on every commit to `main` |

---

## 2. Website features

### Logins and roles
- **Admin account**, created on first run. It manages phones, SIMs and logins, and can switch between all lines.
- **One login per phone number (SIM):** the username is the phone number. Each line login sees **only its own** messages, contacts and blasts.
- Passwords are hashed with **scrypt**, and sessions use secure HTTP-only cookies (30 days).
- **Change password** for every user.

### Conversations (inbox)
- Every text for a SIM, whether from the website, a blast, or typed/received on the phone, grouped into **threads per number**.
- Unread counts, search by number, name or message text, and the 100 most recent conversations, with search for older ones.
- **Reply from the website**. Replies skip the blast queue and send first.
- Status on each sent message (queued, sending, sent, delivered, failed), with a **retry** link on failures.
- Numbers like `0917…` and `+63917…` are treated as the same person, using the country code setting (**63**).

### New blast
- **Recipients** from contact groups, pasted numbers, or a **CSV/Excel upload** (with optional saving as a new group).
- **Personalization** with `{name}`, `{any column}`, and blank fallbacks like `{name|there}`.
- Live **character and SMS-part counter** (GSM 160/153 or Unicode 70/67).
- **Preview** shows the recipient count, invalid numbers that are skipped, duplicates removed, and sample messages.
- **Send now or schedule** a date and time.

### Blast reports
- Totals: recipients, waiting/sending, sent, delivered, failed, replied, cancelled, plus a progress bar.
- **Recipients table with paging** (100 per page) and filters by status or "replied".
- Shows each recipient's **first reply** after the blast.
- **Pause, resume, cancel, retry failed**, and **export CSV**.

### Contacts
- Contacts and **groups**, with extra fields (for example company or balance) usable in messages.
- **Import from CSV/Excel** into a new or existing group.
- Bulk add to group, remove from group, delete, and per-contact edit.

### Phones & logins (admin)
- **Add phone:** creates a **device token** to paste into the app.
- Phone status (online/offline, last seen), reported **SIM cards** (slot, carrier, number), and a **Full resync** button.
- **Create/edit logins:** phone number, password, phone, SIM, **delay between blast texts**, **daily limit**, pause line.
- **Settings:** default country code.

### Sending controls
- **Per-line delay** between blast texts (default 8 s).
- **Daily limit** per SIM, which resets at **midnight Philippine time**. Leftover texts continue the next day automatically.
- **Texts that fail without leaving the phone don't count** toward the daily limit.
- Texts with no confirmation from the phone after 15 minutes are marked failed.
- Website replies go before blast texts.

### Other
- "**Created by Franzelle**" credit on every page.
- Pages refresh only when something changed, using a cheap change counter, so the database isn't re-read every few seconds.

---

## 3. Android app: "SMS Blast Gateway" (v1.2)

| Feature | Details |
|---|---|
| Sending | Sends through the **chosen SIM** (dual-SIM supported) with `SmsManager`, including long multi-part texts |
| Status reports | Reports **sent / failed** (with plain-English error reasons) and **delivered / not delivered** back to the website; retries reports when offline |
| Full SMS sync | Uploads the phone's **whole SMS history** (inbox, sent, failed) and every new message, including ones typed in the phone's own Messages app |
| Check-ins | Every **3 s** while texts are waiting, every **10 s** when idle (set by the server) |
| Background | Runs as a **foreground service** with a notification; restarts itself (15-min keep-alive alarm, after swipe-away, after reboot); wake lock |
| Setup checklist | ✅/❌ for SMS, Phone, Notifications, Battery (Unrestricted), Auto-start, each with a **Fix** button that guides through Android's "Allow restricted settings" |
| URL cleanup | Cleans pasted addresses like `…/#/admin` automatically; clear error messages (wrong URL, server down, bad token) |

### Phone helper scripts (Windows): `phone-scripts/` folder in the repo
- **`install-sms-gateway.bat`:** installs or updates the app over **USB or Wi-Fi debugging** on every connected phone, grants all permissions (avoiding the Play Protect block and the "restricted setting" lock), allows background running, and raises Android's 30-texts-per-30-minutes limit.
- **`grant-sms-permissions.bat`:** grants the permissions on an already-installed app.

---

## 4. Database

### Which database is used
The server picks automatically:
1. **`POSTGRES_URL` set** → **Supabase/PostgreSQL** (used on Vercel)
2. Otherwise **`TURSO_DATABASE_URL` set** → Turso (older setup, no longer used)
3. Otherwise → **local SQLite file** (used on the PC)

### Tables
`users`, `sessions`, `devices`, `device_sims`, `lines`, `contacts`, `groups`, `group_members`, `blasts`, `messages`, `threads`, `settings`

### Running totals (efficiency)
Database **triggers** keep totals up to date as messages change, instead of re-counting thousands of rows:
- per line: queued, unread, sent today, change counter
- per blast: queued, sending, sent, delivered, failed, cancelled, replied
- per conversation (`threads`): total, unread, latest message

This change came after Turso's free plan blocked the database for reading too many rows. Typical requests now read only a handful of rows.

### Security
- On Supabase, **row level security** is turned on for every table, so Supabase's public web API can't read the data. The app connects as the table owner.
- The GitHub repo is **private**; the old database file in it is no longer exposed publicly.

---

## 5. Hosting options

| Option | How | Notes |
|---|---|---|
| **Vercel + Supabase** (current live) | Commit to GitHub `main` → Vercel deploys | No PC needed; free plans; Supabase pauses only after a week with no activity |
| **Your PC** | `set PORT=8080` then `npm start` (or `start-server.bat`) | Local SQLite file, unlimited; PC must stay on |
| Phones reaching the PC | Same Wi-Fi: `http://<PC IP>:<port>` (allow it in Windows Firewall). Mobile data: Cloudflare Tunnel | Router port forwarding often fails in the Philippines (CGNAT) |

---

## 6. Phone & carrier limits (good to know)

- **Android limit:** removed by `install-sms-gateway.bat`. Xiaomi/Redmi phones also need **Send SMS → Always allow** in the app's permissions.
- **Carrier limits:** these are the carriers' anti-spam protection and aren't bypassed. To send more safely: use **more SIMs**, moderate daily limits, longer delays, and keep messages short (each extra SMS part costs load).
- **Error code 111 / Generic failure:** usually means no load, an expired promo, a SIM blocked by the carrier, or no signal.
- **Delivered vs sent:** "delivered" needs a carrier report, which some networks don't send.
- Regular SMS only: **MMS and RCS chats aren't synced.**
- Send only to people who agreed to receive messages, and honor stop requests (Data Privacy Act).

---

## 7. Version history

| Version | What changed |
|---|---|
| 1.0 | Website (logins per number, conversations, blasts, reports, contacts, admin), Android gateway app, local SQLite, Cloudflare tunnel |
| App 1.1 | Setup checklist with Fix buttons (no USB needed), background keep-alive, auto-start shortcuts, URL cleanup, clearer errors |
| Web 1.1 | Moved to **Vercel + Turso**; pages reload only on changes; phone checks in slower when idle; daily limit uses Philippine time |
| App 1.2 | Follows the server's check-in interval (3 s busy / 10 s idle) |
| Web 1.2 | Vercel startup fixes; "Created by Franzelle" credit; repo made private |
| Web 1.3 | **Running totals via triggers** (database reads cut by over 99%), paged blast reports, failed texts don't use the daily limit |
| Web 1.4 | Moved to **Supabase (PostgreSQL)** in Singapore; Vercel functions moved to Singapore; row level security |

---

## 8. Ideas not yet built

- **Sending hours** (for example 8 AM to 8 PM only), so blasts don't send right after midnight
- **Auto-retry** when the phone hits Android's sending limit, instead of marking the text failed
- **Multiple admin accounts** (for example one for the co-creator)
- Flagging invalid Philippine mobile numbers (not `09…` with 11 digits) in the blast preview
- Separate "not delivered" status and more precise sent/delivered times for multi-part texts
- Optional sending through a licensed bulk-SMS provider (sender name "iACADEMY")
- Automatic daily backup of the local database file
