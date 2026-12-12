// Opt-in notices for routine session events only. Game-related errors, trailer
// failures, achievements, recordings and downloads keep their own producers.
export function installGameSessionNotifications({ state, on, pushNotification, t }) {
  let knownRunning = new Set(state.running);
  const notify = (game, body) => pushNotification({
    title: game.name,
    body,
    icon: 'gamepad',
    kind: 'game',
    gameId: game.id,
  });
  const started = on('running', () => {
    const previous = knownRunning;
    knownRunning = new Set(state.running);
    // Track the baseline while disabled as well: switching on shouldn't
    // replay notifications for games which were already in progress.
    if (state.settings.gameSessionNotifications !== true) return;
    for (const id of knownRunning) {
      if (previous.has(id)) continue;
      const game = state.games.find(g => g.id === id);
      if (game) notify(game, t('Game started.'));
    }
  });
  const ended = on('game-exited', event => {
    if (state.settings.gameSessionNotifications !== true || !event || event.shortLived) return;
    const game = state.games.find(g => g.id === event.id);
    if (!game) return;
    const minutes = Math.max(0, Number(event.minutes) || 0);
    notify(game, minutes
      ? t(minutes === 1 ? 'You played for 1 minute.' : 'You played for {n} minutes.', { n: minutes })
      : t('Session ended.'));
  });
  return () => { started(); ended(); };
}
