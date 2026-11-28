describe('Session refresh scheduling', () => {
  it('does not start a session polling timer for every title card', () => {
    cy.viewport(1100, 700);
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/discover', [
      { id: 1, type: 4, enabled: true, isBuiltIn: true, order: 0 },
    ]);
    cy.intercept('GET', '/api/v1/discover/trending*', {
      page: 1,
      totalPages: 1,
      totalResults: 20,
      results: Array.from({ length: 20 }, (_, index) => ({
        id: index + 1,
        mediaType: 'movie',
        title: `Movie ${index + 1}`,
        overview: '',
        posterPath: null,
        releaseDate: '2024-01-01',
        voteAverage: 7,
      })),
    });
    cy.visit('/', {
      onBeforeLoad(win) {
        const original = win.setTimeout.bind(win);
        let refreshTimers = 0;
        win.setTimeout = ((handler, delay, ...args) => {
          if (delay === 30000) refreshTimers++;
          return original(handler, delay, ...args);
        }) as typeof win.setTimeout;
        Object.defineProperty(win, 'refreshTimerCount', {
          get: () => refreshTimers,
        });
      },
    });
    cy.get('[data-testid=title-card]').should('have.length', 20);
    cy.window().then((win) => {
      expect(win['refreshTimerCount']).to.be.at.most(5);
    });
  });

  it('still refreshes session permissions on the polling interval', () => {
    cy.loginAsAdmin();
    cy.request('/api/v1/auth/me').then(({ body }) => {
      let user = body;
      cy.clock(Date.now(), ['setTimeout', 'clearTimeout', 'Date']);
      cy.intercept('GET', '/api/v1/auth/me', (req) => req.reply(user)).as('me');
      cy.visit('/');
      cy.wait('@me');
      cy.get('[data-testid=discover-start-editing]').should('exist');
      cy.then(() => {
        user = { ...user, permissions: 32 };
      });
      cy.tick(30000);
      cy.wait('@me');
      cy.get('[data-testid=discover-start-editing]').should('not.exist');
    });
  });
});
