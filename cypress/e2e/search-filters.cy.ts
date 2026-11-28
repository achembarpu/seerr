describe('Search filters', () => {
  it('loads the language picker when the filters are opened', () => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/languages', [
      { iso_639_1: 'en', english_name: 'English' },
      { iso_639_1: 'fr', english_name: 'French' },
    ]).as('languages');
    cy.intercept('GET', '/api/v1/search?*', {
      page: 1,
      totalPages: 0,
      totalResults: 0,
      results: [],
    });
    cy.intercept('GET', '/api/v1/search/suggestions?*', { results: [] });

    cy.visit('/search?query=example');
    cy.contains('button', '0 Active Filters').should('be.visible');
    cy.get('@languages.all').should('have.length', 0);
    cy.contains('button', '0 Active Filters').click();
    cy.wait('@languages');
    cy.get('#smart-media-type').select('movie');
    cy.get('button[aria-label="Close panel"]').click();
    cy.contains('button', '1 Active Filter').click();
    cy.get('#smart-media-type').should('have.value', 'movie');
    cy.contains('All Languages').should('be.visible');
  });
});
