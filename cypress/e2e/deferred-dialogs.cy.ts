describe('Deferred dialogs', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/status*', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.restartRequired = false;
        res.headers['cache-control'] = 'no-store';
      });
    });
  });

  it('shows a restart alert and allows it to be dismissed', () => {
    cy.intercept('GET', '/api/v1/settings/discover', []);
    cy.intercept(
      {
        method: 'GET',
        pathname: '/api/v1/status',
        query: { checkUpdateAvailable: 'false' },
      },
      (req) => {
        delete req.headers['if-none-match'];
        delete req.headers['if-modified-since'];
        req.continue((res) => {
          res.body.restartRequired = true;
          res.headers['cache-control'] = 'no-store';
        });
      }
    ).as('status');
    cy.visit('/');
    cy.wait('@status').its('response.body.restartRequired').should('eq', true);
    cy.contains('[role="dialog"]', 'Server Restart Required')
      .should('be.visible')
      .contains('button', 'Close')
      .click();
    cy.contains('[role="dialog"]', 'Server Restart Required').should(
      'not.exist'
    );
  });

  it('opens and closes the profile warning dialog', () => {
    cy.intercept('GET', '/api/v1/settings/discover', []);
    cy.intercept('GET', '/api/v1/auth/me', (req) => {
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      req.continue((res) => {
        res.body.warnings = ['userEmailRequired'];
        res.headers['cache-control'] = 'no-store';
      });
    }).as('currentUser');
    cy.visit('/');
    cy.wait('@currentUser')
      .its('response.body.warnings')
      .should('include', 'userEmailRequired');
    cy.contains('button', 'Profile is incomplete').click();
    cy.contains('[role="dialog"]', 'Add Email')
      .should('be.visible')
      .contains('button', 'Cancel')
      .click();
    cy.contains('[role="dialog"]', 'Add Email').should('not.exist');
  });

  it('keeps the page usable while a blocklist dialog loads slowly', () => {
    cy.intercept('GET', '/api/v1/settings/discover', [
      { id: 1, type: 4, enabled: true, isBuiltIn: true, order: 0 },
    ]);
    cy.intercept('GET', '/api/v1/discover/trending*', {
      page: 1,
      totalPages: 1,
      totalResults: 1,
      results: [
        {
          id: 603,
          mediaType: 'movie',
          title: 'The Matrix',
          overview: '',
          voteAverage: 8,
          releaseDate: '1999-03-31',
        },
      ],
    });
    cy.intercept('GET', '/api/v1/movie/603', { id: 603, title: 'The Matrix' });
    cy.visit('/');
    cy.get('[data-testid="title-card"] [role="link"]').trigger('mouseover');
    cy.intercept('GET', '**/_next/static/chunks/*.js', (req) => {
      req.on('response', (res) => res.setDelay(1500));
    });
    cy.get('[aria-label="Add to Blocklist"]').click();
    cy.get('[data-testid="loading-modal"]').should('be.visible');
    cy.get('body').should('have.css', 'overflow', 'hidden');
    cy.contains('[role="dialog"]', 'Blocklist Movie')
      .should('be.visible')
      .contains('button', 'Cancel')
      .click();
    cy.contains('[role="dialog"]', 'Blocklist Movie').should('not.exist');
    cy.get('body').should('not.have.css', 'overflow', 'hidden');
  });
});
