describe('Discover filters', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
  });

  it('opens, updates, and reopens movie filters', () => {
    cy.visit('/discover/movies');
    cy.contains('button', '0 Active Filters').click();
    cy.contains('h2', 'Filters').should('be.visible');
    cy.contains('button', 'PG-13').click();
    cy.location('search').should('include', 'certification=PG-13');

    cy.get('button[aria-label="Close panel"]').click();
    cy.get('button[aria-label="Close panel"]').should('not.exist');
    cy.contains('button', '1 Active Filter').click();
    cy.contains('h2', 'Filters').should('be.visible');
    cy.contains('button', 'Clear Active Filters').should('be.enabled');
  });

  it('opens series filters', () => {
    cy.visit('/discover/tv');
    cy.contains('button', '0 Active Filters').click();
    cy.contains('h2', 'Filters').should('be.visible');
    cy.contains('div', /^First Air Date$/).should('be.visible');
    cy.contains('span', /^Status$/).should('be.visible');
  });
});
