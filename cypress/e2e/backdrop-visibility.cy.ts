describe('Rotating backdrops', () => {
  it('pauses a person backdrop while it is offscreen and resumes on return', () => {
    cy.loginAsAdmin();
    cy.viewport(1280, 600);
    cy.clock(Date.now(), ['setInterval', 'clearInterval']);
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
    }).as('person');
    cy.intercept('GET', '/api/v1/person/123/combined_credits', {
      id: 123,
      cast: Array.from({ length: 24 }, (_, index) => ({
        id: index + 1,
        mediaType: 'movie',
        title: `Movie ${index + 1}`,
        character: 'Actor',
        releaseDate: '2020-01-01',
        voteAverage: 7,
        voteCount: 500,
        episodeCount: 0,
        backdropPath: `/backdrop-${index}.jpg`,
      })),
      crew: [],
    }).as('credits');
    cy.intercept('GET', 'https://image.tmdb.org/t/p/**', { statusCode: 204 });
    cy.visit('/person/123');
    cy.wait(['@person', '@credits']);
    cy.get('img[src*="backdrop-0.jpg"]').should('exist');
    cy.get('img[src*="backdrop-1.jpg"]').should('exist');
    cy.scrollTo('bottom');
    cy.window().its('scrollY').should('be.greaterThan', 500);
    cy.wait(300);
    cy.document().then((doc) => {
      Object.defineProperty(doc, 'hidden', { configurable: true, value: true });
      doc.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(doc, 'hidden', {
        configurable: true,
        value: false,
      });
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    cy.tick(18000);
    cy.wait(100);
    cy.get('img[src*="backdrop-2.jpg"]').should('not.exist');

    cy.scrollTo('top');
    cy.wait(300);
    cy.tick(6000);
    cy.get('img[src*="backdrop-2.jpg"]').should('exist');
  });

  it('pauses image rotation while hidden and resumes when visible', () => {
    cy.clearCookies();
    cy.clock(Date.now(), ['setInterval', 'clearInterval']);
    cy.intercept('GET', '/api/v1/backdrops', [
      '/first.jpg',
      '/second.jpg',
      '/third.jpg',
      '/fourth.jpg',
    ]).as('backdrops');
    cy.visit('/login', {
      onBeforeLoad(win) {
        Object.defineProperty(win.document, 'hidden', {
          configurable: true,
          value: true,
        });
      },
    });
    cy.wait('@backdrops');
    cy.get('img[src*="first.jpg"]').should('exist');
    cy.get('img[src*="second.jpg"]').should('exist');
    // Let React install the rotation effect before advancing the fake clock.
    cy.wait(100);
    cy.tick(18000);
    cy.wait(100);
    cy.get('img[src*="third.jpg"]').should('not.exist');

    cy.document().then((doc) => {
      Object.defineProperty(doc, 'hidden', {
        configurable: true,
        value: false,
      });
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    cy.tick(6000);
    cy.wait(100);
    cy.get('img[src*="third.jpg"]').should('exist');

    cy.document().then((doc) => {
      Object.defineProperty(doc, 'hidden', { configurable: true, value: true });
      doc.dispatchEvent(new Event('visibilitychange'));
    });
    cy.tick(18000);
    cy.wait(100);
    cy.get('img[src*="fourth.jpg"]').should('not.exist');
  });
});
