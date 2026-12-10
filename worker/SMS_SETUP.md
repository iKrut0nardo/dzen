# SMS reminders

SMS reminders are disabled until a provider account is configured. The current adapter uses the Messaggio SMS API. No account or balance is required during development.

After the project owner creates and funds a Messaggio account and registers an SMS sender ID, configure both values as Worker secrets from this directory:

```sh
npx wrangler secret put MESSAGGIO_LOGIN
npx wrangler secret put MESSAGGIO_SENDER
npx wrangler d1 migrations apply dzen-bookings --remote
npx wrangler deploy
```

`MESSAGGIO_LOGIN` is the API login for the `Messaggio-Login` request header. `MESSAGGIO_SENDER` is the approved sender ID. Do not put either value in website code or commit them to the repository.

The booking form only enables the SMS option when both secrets exist. A customer must opt in to SMS when booking. The Worker then sends one reminder around 24 hours before the appointment and marks it sent only after the provider accepts the request. Old bookings default to no reminders.
