// Per-client permissions. A permission gates MCP tools server-side
// regardless of what the underlying OAuth grants allow.
export const ALL_PERMISSIONS = [
  'mail.accounts.read',
  'mail.search',
  'mail.read',
  'mail.draft',
  'mail.modify',
  'mail.send',
  'calendar.read',
  'calendar.write',
  'drive.read',
] as const;

export type Permission = (typeof ALL_PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<Permission, string> = {
  'mail.accounts.read': 'List accounts',
  'mail.search': 'Search mail',
  'mail.read': 'Read messages & threads',
  'mail.draft': 'Create drafts',
  'mail.modify': 'Archive / mark read / trash',
  'mail.send': 'Send email',
  'calendar.read': 'Read calendars',
  'calendar.write': 'Create & manage events',
  'drive.read': 'Search & read documents',
};

export const DEFAULT_PERMISSIONS: Permission[] = ['mail.accounts.read', 'mail.search', 'mail.read', 'mail.draft'];

export function isPermission(value: string): value is Permission {
  return (ALL_PERMISSIONS as readonly string[]).includes(value);
}

// What an OAuth consent screen pre-selects: account listing and mail
// search/read only. Anything else (drafting included) must be ticked by the
// owner explicitly — OAuth grants deliberately do NOT inherit DEFAULT_PERMISSIONS.
export const OAUTH_DEFAULT_PERMISSIONS: Permission[] = ['mail.accounts.read', 'mail.search', 'mail.read'];
