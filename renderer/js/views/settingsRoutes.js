// Compatibility aliases for merged/read-only Settings pages.
const legacy = {
  system: { 'System Software': 'Version and Backup', 'Settings Backup': 'Version and Backup' },
  home: { Clock: 'Layout' },
  accessories: { Shortcuts: 'Controllers', 2: 'Controllers' },
  users: { 'Linked Platforms': 'Profile', Achievements: 'Steam Friends', 3: 'Steam Friends', 4: 'Profile' },
};
export function resolveSettingsRoute(params) {
  if (params.category === 'about') return { ...params, category: 'system', section: 'Version and Backup' };
  const aliases = Object.hasOwn(legacy, params.category) ? legacy[params.category] : null;
  return aliases && Object.hasOwn(aliases, params.section) ? { ...params, section: aliases[params.section] } : params;
}
