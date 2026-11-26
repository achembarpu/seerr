const page = {
  page: 1,
  totalPages: 1,
  totalResults: 10,
  results: Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    mediaType: 'movie',
    title: `Test movie ${index + 1}`,
    overview: '',
    posterPath: null,
    releaseDate: '2024-01-01',
    voteAverage: 7,
  })),
};

describe('Deferred sliders', () => {
  beforeEach(() => {
    cy.viewport(1100, 700);
    cy.loginAsAdmin();
  });

  it('loads lower home rows as they approach the viewport', () => {
    cy.intercept('GET', '/api/v1/settings/discover', [
      ...Array.from({ length: 8 }, (_, index) => ({
        id: index + 1,
        type: 4,
        enabled: true,
        isBuiltIn: true,
        order: index,
      })),
      { id: 9, type: 19, data: '999', enabled: true, order: 8 },
    ]);
    cy.intercept('GET', '/api/v1/discover/trending*', page).as('trending');
    cy.intercept('GET', '/api/v1/discover/tv/network/999*', page).as('network');

    cy.visit('/');
    cy.wait('@trending');
    cy.contains('Test movie 1').should('be.visible');
    cy.get('@network.all').should('have.length', 0);
    cy.get('[data-slider-id="9"]').scrollIntoView();
    cy.wait('@network');
    cy.get('[data-slider-id="9"]')
      .contains('Test movie 1')
      .should('be.visible');
  });

  for (const path of ['/movie/438148', '/tv/66732']) {
    it(`waits until the related titles are near view on ${path}`, () => {
      cy.intercept('GET', '/api/v1/search/smart/similar*', page).as('similar');
      cy.visit(path);
      cy.get('[data-testid=media-title]').should('be.visible');
      cy.get('@similar.all').should('have.length', 0);
      cy.get('[data-testid=deferred-slider]').scrollIntoView();
      cy.wait('@similar');
      cy.get('[data-testid=deferred-slider]')
        .contains('Test movie 1')
        .should('be.visible');
    });
  }
});
