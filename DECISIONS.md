# Decisions

- Rewrite profile references and recalculate affected splits in one D1 batch instead of storing aliases, so existing expense and balance reads use the kept profile directly.
- Require `coniglio` only as protection against accidental confirmation, not as authentication.
- Delete the removed profile's tokens and keyring links instead of transferring them, so its device access is revoked.
