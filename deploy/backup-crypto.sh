#!/bin/sh
# Authenticated backup encryption (RIV-REV-019). Source this file:  . ./backup-crypto.sh
#
# Format "RIVEBK2" (version 2), encrypt-then-MAC with OpenSSL only (works on the VPS, in the backup container and on GitHub runners):
#   file  = "RIVEBK2\n" (8 bytes) | salt (8 random bytes) | AES-256-CBC ciphertext | HMAC-SHA256 (32 bytes)
#   keys  = PBKDF2-HMAC-SHA256, 600000 iterations, from BACKUP_PASSPHRASE; the encryption key/IV use the file's random salt, the MAC key
#           uses a second salt derived from it (sha256("RIVEBK2-mac" + salt)), so the two keys are independent.
#   The HMAC covers magic + ciphertext (so also the salt) and is checked BEFORE any decryption: a wrong passphrase, a flipped bit, a cut file
#   or a swapped header is refused with a clear message and no plaintext is written.
# Legacy files (no magic, plain `openssl enc -aes-256-cbc -pbkdf2`, 100000 iterations, unauthenticated) are still readable so old backups
# can be restored; rive_decrypt_backup prints a warning for them. New backups are always version 2.
#
# The passphrase is read from the environment (BACKUP_PASSPHRASE) and never put on a command line. The derived (not the passphrase) MAC key is passed to
# openssl dgst as an argument; it is per file and useless without that file.
RIVE_BK_MAGIC="RIVEBK2"
RIVE_BK_ITER=600000

_rive_bk_mac_key() { # $1 = salt hex (16 chars)
  _msalt=$(printf 'RIVEBK2-mac%s' "$1" | openssl dgst -sha256 -r | cut -c1-16)
  openssl enc -aes-256-cbc -pbkdf2 -iter "$RIVE_BK_ITER" -md sha256 -S "$_msalt" -P -pass env:BACKUP_PASSPHRASE 2>/dev/null | sed -n 's/^key=//p'
}

_rive_bk_tag_bin() { # $1 = file to authenticate, $2 = salt hex ; prints the 32 raw HMAC bytes
  _k=$(_rive_bk_mac_key "$2")
  [ -n "$_k" ] || return 1
  openssl dgst -sha256 -mac HMAC -macopt "hexkey:$_k" -binary "$1"
}

_rive_bk_tag() { # same, as 64 hex characters
  _rive_bk_tag_bin "$1" "$2" | od -An -v -tx1 | tr -d ' \n'
}

rive_encrypt_backup() { # $1 = plain file, $2 = output file
  [ -n "${BACKUP_PASSPHRASE:-}" ] && [ "${#BACKUP_PASSPHRASE}" -ge 16 ] || { echo "BACKUP_PASSPHRASE missing or shorter than 16" >&2; return 1; }
  _tmp="$2.body.$$"
  _saltfile="$2.salt.$$"
  openssl rand 8 > "$_saltfile" || { rm -f "$_saltfile"; return 1; }
  _salt=$(od -An -v -tx1 "$_saltfile" | tr -d ' \n')
  { printf '%s\n' "$RIVE_BK_MAGIC"; cat "$_saltfile"; openssl enc -aes-256-cbc -pbkdf2 -iter "$RIVE_BK_ITER" -md sha256 -S "$_salt" -pass env:BACKUP_PASSPHRASE -in "$1"; } > "$_tmp" || { rm -f "$_tmp" "$_saltfile"; return 1; }
  rm -f "$_saltfile"
  _tagfile="$2.tag.$$"
  _rive_bk_tag_bin "$_tmp" "$_salt" > "$_tagfile" || { rm -f "$_tmp" "$_tagfile"; return 1; }
  [ "$(wc -c < "$_tagfile")" -eq 32 ] || { rm -f "$_tmp" "$_tagfile"; echo "could not compute the backup MAC" >&2; return 1; }
  cat "$_tmp" "$_tagfile" > "$2" || { rm -f "$_tmp" "$_tagfile" "$2"; return 1; }
  rm -f "$_tmp" "$_tagfile"
}

rive_decrypt_backup() { # $1 = encrypted file, $2 = output file
  [ -n "${BACKUP_PASSPHRASE:-}" ] || { echo "BACKUP_PASSPHRASE is missing" >&2; return 1; }
  _first=$(head -c 8 "$1" | tr -d '\n')
  if [ "$_first" != "$RIVE_BK_MAGIC" ]; then
    echo "WARNING: legacy (unauthenticated) backup format; restoring anyway, then re-encrypt it with rive_encrypt_backup" >&2
    openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE -in "$1" -out "$2" || { rm -f "$2"; echo "CANNOT DECRYPT: wrong BACKUP_PASSPHRASE or a damaged file" >&2; return 1; }
    return 0
  fi
  _size=$(wc -c < "$1")
  [ "$_size" -gt 64 ] || { echo "BACKUP REJECTED: file is too short" >&2; return 1; }
  _body="$2.body.$$"
  head -c $((_size - 32)) "$1" > "$_body"
  _got=$(tail -c 32 "$1" | od -An -v -tx1 | tr -d ' \n')
  # layout: "RIVEBK2\n"(8) + salt(8) + ciphertext
  _salt=$(dd if="$_body" bs=1 skip=8 count=8 2>/dev/null | od -An -v -tx1 | tr -d ' \n')
  [ "${#_salt}" -eq 16 ] || { rm -f "$_body"; echo "BACKUP REJECTED: header damaged" >&2; return 1; }
  _want=$(_rive_bk_tag "$_body" "$_salt") || { rm -f "$_body"; return 1; }
  if [ "$_got" != "$_want" ]; then
    rm -f "$_body"
    echo "BACKUP REJECTED: authentication failed (wrong BACKUP_PASSPHRASE, or the file was changed or damaged). Nothing was decrypted." >&2
    return 1
  fi
  tail -c +17 "$_body" > "$_body.ct"
  openssl enc -d -aes-256-cbc -pbkdf2 -iter "$RIVE_BK_ITER" -md sha256 -S "$_salt" -pass env:BACKUP_PASSPHRASE -in "$_body.ct" -out "$2" || { rm -f "$_body" "$_body.ct" "$2"; echo "CANNOT DECRYPT" >&2; return 1; }
  rm -f "$_body" "$_body.ct"
}
