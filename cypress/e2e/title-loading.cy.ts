describe('Title loading', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
  });

  for (const [kind, id] of [
    ['movie', '438148'],
    ['tv', '66732'],
    ['collection', '544669'],
  ]) {
    it(`reuses the server-rendered ${kind} details`, () => {
      cy.intercept('GET', new RegExp(`/api/v1/${kind}/${id}(?:\\?.*)?$`)).as(
        'details'
      );
      cy.visit(`/${kind}/${id}`);
      cy.get('h1').should('be.visible');
      cy.get('@details.all').should('have.length', 0);
    });
  }

  it('refreshes details when the user returns to the app', () => {
    cy.intercept('GET', /\/api\/v1\/movie\/438148(?:\?.*)?$/).as('details');
    cy.visit('/movie/438148');
    cy.get('[data-testid=media-title]').should('be.visible');
    cy.wait(5500);
    cy.window().then((win) => win.dispatchEvent(new win.Event('focus')));
    cy.wait('@details');
  });
});
