describe('Navigation counts', () => {
  it('does not re-fetch nonzero counts when menus render or open', () => {
    cy.loginAsAdmin();
    cy.viewport(900, 700);
    cy.intercept('GET', '/api/v1/settings/discover', []);
    let pending = 3;
    const badges: number[] = [];
    cy.intercept('GET', '/api/v1/request/count', (req) =>
      req.reply({ pending })
    ).as('requests');
    cy.intercept('GET', '/api/v1/issue/count', { open: 2 }).as('issues');
    cy.intercept('GET', '/api/v1/discover/movies*', {
      page: 1,
      totalPages: 0,
      totalResults: 0,
      results: [],
      keywords: [],
    });
    cy.visit('/', {
      onBeforeLoad(win) {
        Object.defineProperty(win.navigator, 'setAppBadge', {
          configurable: true,
          value: (count: number) => {
            badges.push(count);
            return Promise.resolve();
          },
        });
        Object.defineProperty(win.navigator, 'clearAppBadge', {
          configurable: true,
          value: () => Promise.resolve(),
        });
      },
    });
    cy.wait('@requests');
    cy.wait('@issues');
    cy.get('[data-testid=sidebar-toggle]').click();
    cy.wait(500);
    cy.get('@requests.all').should('have.length', 1);
    cy.get('@issues.all').should('have.length', 1);
    cy.wrap(null).should(() => expect(badges).to.include(3));

    cy.then(() => {
      pending = 7;
    });
    cy.get('a[href="/discover/movies"]:visible').first().click();
    cy.wait('@requests');
    cy.wait('@issues');
    cy.get('@requests.all').should('have.length', 2);
    cy.get('@issues.all').should('have.length', 2);
    cy.wrap(null).should(() => expect(badges).to.include(7));
  });

  it('clears a stale app badge on the login page', () => {
    cy.clearCookies();
    let clears = 0;
    cy.visit('/login', {
      onBeforeLoad(win) {
        Object.defineProperty(win.navigator, 'clearAppBadge', {
          configurable: true,
          value: () => {
            clears++;
            return Promise.resolve();
          },
        });
      },
    });
    cy.get('[data-testid=email]').should('be.visible');
    cy.wrap(null).should(() => expect(clears).to.be.greaterThan(0));
  });
});
