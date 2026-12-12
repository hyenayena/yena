/**
 * The public halves of the release keys (ed25519, raw 32 bytes, base64). Only a manifest signed with one of
 * these is installed by an update. The private half never enters the repository: scripts/release.ts keygen
 * makes it outside (see that script). Empty: this build does not update itself.
 */
export const RELEASE_KEYS: readonly string[] = ['9QnlKSeEenJQtBD39KlUxEaMRjJQqF+g3IdZZPIMtPo='];
