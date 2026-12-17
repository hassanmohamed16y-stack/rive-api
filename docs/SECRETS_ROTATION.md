# Rotating secrets

```
deploy/rotate-secret.sh --list                 # what can be rotated, what each rotation breaks
deploy/rotate-secret.sh JWT_SECRET             # replaces the value in deploy/.env, keeps deploy/.env.bak-<time>
```

The new value goes into the file only: it is not printed, not in the process list, not in shell history. The old file is kept as `.env.bak-<time>` (same permissions) and holds the OLD secret, so delete it after the new one works.

The script generates only secrets we choose (JWT, cron, agent webhook, store revalidate, agent token, the webhook verify secrets). Provider keys (Paymob, Cloudinary, Bosta, Meta, Telegram, email, Anthropic, Turnstile) are issued by the provider: rotate them there, then paste the new value. Risky ones (n8n encryption key, 2FA encryption key, database passwords, backup passphrase) are refused with the reason, because a careless rotation loses data or locks people out.

After a rotation: read the "Also:" line the script prints, apply it, then restart the named services. Nothing is restarted for you. Not tested against a real server (tests use a temp file).

When to rotate: right away if a secret was shown in a chat, a screenshot, a log or a repository; when a person who knew it leaves; otherwise at least once a year.
