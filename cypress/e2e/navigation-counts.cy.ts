describe('Navigation counts', () => {
  it('does not fetch manager-only counts for ordinary users while navigating', () => {
    cy.loginAsUser();
    cy.viewport(1280, 800);
    cy.intercept('GET', '/api/v1/settings/discover', []);
    cy.intercept('GET', '/api/v1/request/count', { pending: 3 }).as('requests');
    cy.intercept('GET', '/api/v1/issue/count', { open: 2 }).as('issues');
    cy.intercept('GET', '/api/v1/discover/movies*', {
      page: 1,
      totalPages: 0,
      totalResults: 0,
      results: [],
      keywords: [],
    }).as('movies');
    cy.visit('/');
    cy.get('a[href="/discover/movies"]:visible').first().click();
    cy.wait('@movies');
    cy.get('@requests.all').should('have.length', 0);
    cy.get('@issues.all').should('have.length', 0);
  });

  it('starts fetching the corresponding count when a user gains permission', () => {
    cy.loginAsUser();
    cy.viewport(1280, 800);
    cy.request('/api/v1/auth/me').then(({ body }) => {
      let user = { ...body, permissions: 32 };
      cy.intercept('GET', '/api/v1/auth/me', (req) => req.reply(user)).as('me');
      cy.intercept('GET', '/api/v1/settings/discover', []);
      cy.intercept('GET', '/api/v1/request/count', { pending: 3 }).as(
        'requests'
      );
      cy.intercept('GET', '/api/v1/issue/count', { open: 2 }).as('issues');
      cy.visit('/');
      cy.wait('@me');
      cy.get('@requests.all').should('have.length', 0);
      cy.get('@issues.all').should('have.length', 0);

      cy.then(() => {
        user = { ...user, permissions: 32 | 16 };
      });
      cy.wait(5500);
      cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
      cy.wait('@me');
      cy.wait('@requests');
      cy.contains('a[href="/requests"]:visible', '3');
      cy.get('@issues.all').should('have.length', 0);

      cy.then(() => {
        user = { ...user, permissions: 32 | 16 | 1048576 };
      });
      cy.wait(5500);
      cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
      cy.wait('@me');
      cy.wait('@issues');
      cy.contains('a[href="/issues"]:visible', '2');

      cy.intercept('GET', '/api/v1/discover/movies*', {
        page: 1,
        totalPages: 0,
        totalResults: 0,
        results: [],
        keywords: [],
      }).as('movies');
      cy.then(() => {
        user = { ...user, permissions: 32 };
      });
      cy.wait(5500);
      cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
      cy.wait('@me');
      cy.contains('a[href="/issues"]:visible', '2').should('not.exist');
      cy.wait(300);
      cy.get('@requests.all').then((requestCalls) => {
        const requestsBeforeNavigation = requestCalls.length;
        cy.get('@issues.all').then((issueCalls) => {
          const issuesBeforeNavigation = issueCalls.length;
          cy.get('a[href="/discover/movies"]:visible').first().click();
          cy.wait('@movies');
          cy.get('@requests.all').should(
            'have.length',
            requestsBeforeNavigation
          );
          cy.get('@issues.all').should('have.length', issuesBeforeNavigation);
        });
      });
    });
  });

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
