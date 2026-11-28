describe('Title management panels', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/radarr').as('radarr');
    cy.intercept('GET', '/api/v1/settings/sonarr').as('sonarr');
    cy.intercept('GET', '/api/v1/media/*/watch_data').as('watchData');
  });

  for (const [type, id, service] of [
    ['movie', '438148', 'radarr'],
    ['tv', '66732', 'sonarr'],
  ]) {
    it(`loads ${type} management data only when opened`, () => {
      cy.visit(`/${type}/${id}`);
      cy.get('[data-testid=media-title]').should('be.visible');
      cy.wait(500);
      cy.get('@radarr.all').should('have.length', 0);
      cy.get('@sonarr.all').should('have.length', 0);
      cy.get('@watchData.all').should('have.length', 0);

      cy.visit(`/${type}/${id}?manage=1`);
      cy.get('button[aria-label="Close panel"]').should('be.visible');
      cy.wait(`@${service}`);
      cy.get(`@${service === 'radarr' ? 'sonarr' : 'radarr'}.all`).should(
        'have.length',
        0
      );
      cy.get('button[aria-label="Close panel"]').click();
      cy.get('button[aria-label="Close panel"]').should('not.exist');
    });
  }

  for (const [type, id] of [
    ['movie', '438148'],
    ['tv', '66732'],
  ]) {
    it(`opens and reopens the ${type} blocklist dialog`, () => {
      cy.visit(`/${type}/${id}`);
      cy.get('button[aria-label="Add to Blocklist"]').click();
      cy.get('[data-testid=modal-title]')
        .first()
        .should('contain', 'Blocklist');
      cy.get('[data-testid=modal-cancel-button]').click();
      cy.get('[data-testid=modal-title]').should('not.exist');
      cy.get('button[aria-label="Add to Blocklist"]').click();
      cy.get('[data-testid=modal-title]')
        .first()
        .should('contain', 'Blocklist');
      cy.get('[data-testid=modal-cancel-button]').click();
    });
  }

  it('opens the issue dialog for available media', () => {
    cy.visit('/movie/438148');
    cy.get('script#__NEXT_DATA__')
      .invoke('text')
      .then((text) => {
        const movie = JSON.parse(text).props.pageProps.movie;
        cy.intercept('GET', '/api/v1/movie/438148', {
          ...movie,
          mediaInfo: {
            id: 9876,
            tmdbId: 438148,
            mediaType: 'movie',
            status: 5,
            status4k: 1,
            requests: [],
            issues: [],
            seasons: [],
            downloadStatus: [],
            downloadStatus4k: [],
          },
        }).as('movie');
      });
    cy.wait(5500);
    cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
    cy.wait('@movie');
    cy.get('@watchData.all').should('have.length', 0);
    cy.get('button[aria-label="Report an Issue"]').click();
    cy.get('[data-testid=modal-title]')
      .first()
      .should('contain', 'Report an Issue');
    cy.get('[data-testid=modal-cancel-button]').click();
    cy.get('[data-testid=modal-title]').should('not.exist');
    cy.intercept('GET', '/api/v1/media/9876/watch_data', {
      data: { users: [], playCount: 4, playCount7Days: 1, playCount30Days: 2 },
    }).as('openWatchData');
    cy.get('button[aria-label="Manage Movie"]').click();
    cy.wait('@openWatchData');
    cy.get('button[aria-label="Close panel"]').click();
  });
});
