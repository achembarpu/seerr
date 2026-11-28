describe('Request dialogs', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
  });

  for (const [path, button, title] of [
    ['/movie/438148', 'Request', 'Request Movie'],
    ['/tv/66732', 'Request', 'Request Series'],
    ['/collection/544669', 'Request Collection', 'Request Collection'],
  ]) {
    it(`opens and closes the ${title.toLowerCase()} dialog`, () => {
      cy.visit(path);
      cy.contains('button', new RegExp(`^${button}$`)).click();
      cy.get('[data-testid=modal-title]').should('contain', title);
      cy.get('[data-testid=modal-cancel-button]').click();
      cy.get('[data-testid=modal-title]').should('not.exist');
    });
  }
});
