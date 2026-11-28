describe('Person credits', () => {
  it('sorts credits and updates cards when the credit data changes', () => {
    cy.loginAsAdmin();
    cy.viewport(1280, 800);
    cy.intercept('GET', '/api/v1/person/123', {
      id: 123,
      name: 'Test Person',
      knownForDepartment: 'Acting',
      biography: '',
      birthday: '',
      deathday: '',
      adult: false,
      gender: 0,
      popularity: 1,
    });
    const credits = {
      id: 123,
      cast: Array.from({ length: 200 }, (_, index) => ({
        id: index + 1,
        mediaType: 'movie',
        title: `Movie ${index + 1}`,
        character: 'Actor',
        releaseDate: `${2000 + (index % 20)}-01-01`,
        voteAverage: index === 0 ? 9.5 : 5,
        voteCount: 500,
        episodeCount: 0,
      })),
      crew: [],
    };
    cy.intercept('GET', '/api/v1/person/123/combined_credits', (req) =>
      req.reply(credits)
    ).as('credits');
    cy.visit('/person/123');
    cy.wait('@credits');
    cy.get('[data-testid=title-card]').should('have.length', 200);
    cy.get('[data-testid=title-card-title]')
      .first()
      .should('have.text', 'Movie 1');
    cy.get('select[aria-label="Sort credits"]:visible')
      .first()
      .select('newest');
    cy.get('[data-testid=title-card-title]')
      .first()
      .should('have.text', 'Movie 20');
    cy.get('select[aria-label="Sort credits"]:visible').first().select('top');
    cy.get('[data-testid=title-card-title]')
      .first()
      .should('have.text', 'Movie 1');

    cy.then(() => {
      credits.cast[0].title = 'Updated Movie 1';
    });
    cy.wait(5500);
    cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
    cy.wait('@credits');
    cy.get('[data-testid=title-card-title]')
      .first()
      .should('have.text', 'Updated Movie 1');
  });

  it('updates card actions when the current user permissions change', () => {
    cy.loginAsAdmin();
    cy.request('/api/v1/auth/me').then(({ body }) => {
      let user = body;
      cy.intercept('GET', '/api/v1/auth/me', (req) => req.reply(user)).as('me');
      cy.intercept('GET', '/api/v1/person/123', {
        id: 123,
        name: 'Test Person',
        knownForDepartment: 'Acting',
        biography: '',
        birthday: '',
        deathday: '',
        adult: false,
        gender: 0,
        popularity: 1,
      });
      cy.intercept('GET', '/api/v1/person/123/combined_credits', {
        id: 123,
        cast: [
          {
            id: 1,
            mediaType: 'movie',
            title: 'Movie 1',
            character: 'Actor',
            releaseDate: '2020-01-01',
            voteAverage: 7,
            voteCount: 500,
            episodeCount: 0,
          },
        ],
        crew: [],
      });
      cy.visit('/person/123');
      cy.wait('@me');
      cy.get('[data-testid=title-card]')
        .contains('button', 'Request')
        .should('exist');
      cy.then(() => {
        user = { ...user, permissions: 0 };
      });
      cy.wait(5500);
      cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
      cy.wait('@me');
      cy.get('[data-testid=title-card]')
        .contains('button', 'Request')
        .should('not.exist');
    });
  });
});
