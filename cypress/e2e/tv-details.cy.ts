describe('TV Details', () => {
  it('loads a tv details page', () => {
    cy.loginAsAdmin();
    // Try to load stranger things
    cy.visit('/tv/66732');

    cy.get('[data-testid=media-title]').should(
      'contain',
      'Stranger Things (2016)'
    );
  });

  it('shows seasons and expands episodes', () => {
    cy.loginAsAdmin();

    // Try to load stranger things
    cy.visit('/tv/66732');

    // intercept request for season info
    cy.intercept('/api/v1/tv/66732/season/4').as('season4');

    cy.contains('Season 4').should('be.visible').scrollIntoView().click();

    cy.wait('@season4');

    cy.contains('Chapter Nine').should('be.visible');
  });

  it('uses sized TMDB stills and the TVDB image cache', () => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/public', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.cacheImages = true;
      });
    }).as('settings');
    cy.intercept('GET', '/api/v1/tv/66732/season/4', {
      id: 1,
      name: 'Season 4',
      seasonNumber: 4,
      externalIds: {},
      episodes: [
        {
          id: 1,
          episodeNumber: 1,
          name: 'TMDB still',
          stillPath: 'https://image.tmdb.org/t/p/original//example.jpg',
        },
        {
          id: 2,
          episodeNumber: 2,
          name: 'TVDB still',
          stillPath: 'https://artworks.thetvdb.com/banners/example.jpg',
        },
      ],
    }).as('season');
    cy.intercept('GET', '/imageproxy/**', { statusCode: 204 });

    cy.visit('/tv/66732');
    cy.wait('@settings');
    cy.contains('Season 4').scrollIntoView().click();
    cy.wait('@season');
    cy.get('img[src="/imageproxy/tmdb/t/p/w780/example.jpg"]').should('exist');
    cy.get('img[src="/imageproxy/tvdb/banners/example.jpg"]').should('exist');
  });
});
