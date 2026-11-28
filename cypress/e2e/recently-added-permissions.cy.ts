describe('Recently Added slider permissions', () => {
  beforeEach(() => {
    cy.intercept('GET', '/api/v1/settings/discover', [
      { id: 1, type: 1, enabled: true, isBuiltIn: true, order: 0 },
      { id: 2, type: 4, enabled: true, isBuiltIn: true, order: 1 },
    ]);
    cy.intercept('GET', '/api/v1/discover/trending*', {
      page: 1,
      totalPages: 1,
      totalResults: 0,
      results: [],
    }).as('trending');
    cy.intercept('GET', '/api/v1/media?filter=allavailable*', {
      pageInfo: { pages: 1, pageSize: 20, results: 0, page: 1 },
      results: [],
    }).as('recentMedia');
  });

  it('does not fetch media when the user cannot view the slider', () => {
    cy.loginAsUser();
    cy.visit('/');
    cy.wait('@trending');
    cy.get('@recentMedia.all').should('have.length', 0);
    cy.contains('.slider-header', 'Recently Added').should('not.exist');
  });

  it('fetches media for a user who can view the slider', () => {
    cy.loginAsAdmin();
    cy.visit('/');
    cy.wait('@recentMedia');
  });
});
