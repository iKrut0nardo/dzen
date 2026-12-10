# DZEN booking backend

The GitHub Pages site stays static. The Cloudflare Worker exposes the booking and administrator APIs, and Cloudflare D1 stores the schedule, services, and appointments. Administration is through the website at `https://ikrut0nardo.github.io/dzen/admin.html`; the Telegram administrator menu and webhook have been removed.

## What it does

- Returns dates and times that fit the selected services and current schedule.
- Rechecks availability when saving and reserves time in 15-minute blocks.
- Lets the administrator view and delete bookings, edit weekly hours and special dates, and update prices, durations, and service availability.
- Treats dates and times as `Europe/Minsk`; service durations are rounded up to a 15-minute boundary for reservations.

The weekly schedule starts closed. Sign in to the website panel and set weekly hours before accepting bookings.

## Deploy

Requirements: a Cloudflare account, Node.js, and npm.

1. From this directory, install Wrangler and sign in:

   ```sh
   npm install
   npx wrangler login
   ```

2. The D1 database is already configured in `wrangler.toml`. Apply migrations, including removal of the old Telegram administrator state:

   ```sh
   npx wrangler d1 migrations apply dzen-bookings --remote
   ```

3. Set the web administrator password and a separate random session-signing secret. Wrangler prompts for each value; do not put them in Git or `wrangler.toml`:

   ```sh
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put ADMIN_SESSION_SECRET
   ```

4. Deploy the Worker:

   ```sh
   npx wrangler deploy
   ```

5. Publish the website files, including `admin.html`, through GitHub Pages.

The panel session expires after 12 hours. Password attempts are rate limited by IP. The customer reminder channel requires a configured messaging provider and customer opt-in; the delivery adapter is not configured until the provider account and sender are selected.

## Customer data

The database stores the customer's name, phone, selected services, and appointment time. The booking form asks permission to process these details to organize the visit and send a reminder. Before enabling message delivery, publish the operator's privacy notice and set its retention period. Do not commit provider tokens or customer records.
