describe('Custom slider genre picker', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/discover', []);
    cy.intercept('GET', '/api/v1/discover/genreslider/*').as('artwork');
  });

  for (const [label, type] of [
    ['TMDB Movie Genre', 'movie'],
    ['TMDB Series Genre', 'tv'],
  ]) {
    it(`loads ${type} genre names without fetching artwork`, () => {
      cy.intercept('GET', `/api/v1/genres/${type}`, [
        { id: 2, name: 'Drama' },
        { id: 1, name: 'Action' },
      ]).as('genres');
      cy.visit('/');
      cy.get('[data-testid=discover-start-editing]').click();
      cy.get('#sliderType').select(label);
      cy.wait('@genres');
      cy.get(
        '[data-testid=create-discover-option-form] .react-select__control'
      ).click();
      cy.get('.react-select__option').then(($options) => {
        expect([...$options].map((option) => option.textContent)).to.deep.equal(
          ['Action', 'Drama']
        );
      });
      cy.get('@artwork.all').should('have.length', 0);
    });
  }
});
