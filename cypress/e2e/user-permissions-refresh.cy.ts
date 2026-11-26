describe('User permissions', () => {
  it('updates permission-dependent controls when the session refreshes', () => {
    cy.loginAsAdmin();
    cy.request('/api/v1/auth/me').then(({ body }) => {
      let user = body;
      cy.intercept('GET', '/api/v1/auth/me', (req) => req.reply(user)).as('me');
      cy.visit('/');
      cy.wait('@me');
      cy.get('[data-testid=discover-start-editing]').should('exist');

      cy.then(() => {
        user = { ...user, permissions: 32 };
      });
      cy.wait(5500);
      cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
      cy.wait('@me');
      cy.get('[data-testid=discover-start-editing]').should('not.exist');
    });
  });
});
