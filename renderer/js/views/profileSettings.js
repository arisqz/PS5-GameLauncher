// SPDX-License-Identifier: AGPL-3.0-only
import { api, state, refreshSteamView, setSetting, pushNotification } from '../state.js';
import { profiles, activeProfileId, updateProfile, hasPasscode } from '../profiles.js';
import { manageProfilePasscode } from '../ui/passcode.js';
import { optionsMenu, confirmDialog, infoDialog } from '../ui/dialogs.js';
import { t } from '../i18n.js';

function active() { return profiles().find(p => p.id === activeProfileId()); }

/** The Steam accounts on this PC. */
export async function steamAccounts() {
  const list = await api.steamProfileView('list').catch(() => []);
  return Array.isArray(list) ? list : [];
}

/** Choose the profile's Steam account. rows: the accounts, when already loaded (a menu's submenu). */
export async function linkSteam(p = active(), anchor, rows = null) {
  if (!rows) rows = await steamAccounts();
  if (!rows.length && !p.steamId64) {
    return infoDialog({title:'Steam Account', message:'Sign in to Steam on this PC first.'});
  }
  const picked = await optionsMenu({title: 'Steam Account', anchor, items: [
    {label:'Use current Steam account',value:'default',checked:!p.steamId64},
    ...rows.map(a => ({label:a.name, hint:(a.active ? 'In Steam · ' : '') + a.id.slice(-5),value:a.id,checked:p.steamId64 === a.id})),
  ]});
  if (picked) await updateProfile(p.id, {steamId64:picked.value === 'default' ? null : picked.value});
}

export async function checkSteamAccount(automatic = false) {
  const id = state.settings.profileSteamId64;
  if (!id || (automatic && !state.settings.steamSwitchPrompt)) return;
  const accounts = await api.steamProfileView('list').catch(() => []);
  const linked = Array.isArray(accounts) && accounts.find(a => a.id === id);
  if (!linked || linked.active) {
    if (!automatic) await infoDialog({title:'Steam Account',message:linked ? 'Steam is already using this account.' : 'Sign in to this account in Steam first.'});
    return;
  }
  if (state.running.size || state.downloads.items?.some(d => ['active','downloading','installing','updating'].includes(d.status))) {
    if (!automatic) await infoDialog({title:'Steam Account',message:'Finish playing and wait for downloads before changing accounts.'});
    return;
  }
  if (await confirmDialog({title:'Different Steam account',message:t('Use Change Account in Steam to select {name}. Wait for cloud saves to finish first.', { name: linked.name }),confirmLabel:'Open Steam'})) {
    await api.openSteamClient();
  }
}

async function sync() {
  if (!await confirmDialog({title:'Refresh Steam Library',message:'Use your Steam Friends Web API key to fetch games owned by the linked account. Games used locally, including shared games, stay visible.',confirmLabel:'Refresh'})) return;
  try {
    await refreshSteamView('sync');
    await api.scan();
    pushNotification({title:'Steam Library',body:'Library refreshed.',icon:'steam'});
  } catch (e) { await infoDialog({title:'Steam Library',message:String(e)}); }
}

export function profileRows(setup = false) {
  const p = active();
  const linked = state.steamView?.accounts?.find(a => a.id === p.steamId64);
  const rows = setup ? [{type:'text',key:'profileName',label:'Profile Name'}] : [];
  rows.push({type:'action',label:'Login Passcode',value:hasPasscode(p)?'On':'Off', run: el => manageProfilePasscode(p,el)});
  rows.push(
    {type:'action',label:'Steam Account',value:p.steamId64 ? linked?.name || 'Unavailable' : 'Current', run:el => linkSteam(p,el)}
  );
  if (setup) return rows;
  if (p.steamId64) rows.push(
    {type:'action',label:'Check Steam Account',run:() => checkSteamAccount()},
    {type:'toggle',key:'steamSwitchPrompt',label:'Ask to open Steam when accounts differ'},
    {type:'action',label:'Refresh Owned Steam Games',run:sync}
  );
  rows.push({type:'toggle',label:'Hide expired Steam packages',get:() => !!state.settings.filterExpiredSteam,
    set:async v => { await setSetting('filterExpiredSteam',v); await refreshSteamView(); }});
  return rows;
}
