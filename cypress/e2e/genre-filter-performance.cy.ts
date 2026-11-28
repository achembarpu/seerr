describe('Discovery genre filtering', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/genres/movie', [
      { id: 28, name: 'Action' },
      { id: 18, name: 'Drama' },
      { id: 35, name: 'Comedy' },
    ]).as('genres');
    cy.intercept('GET', '/api/v1/discover/movies*', {
      page: 1,
      totalPages: 1,
      totalResults: 0,
      results: [],
    });
  });

  it('filters locally and preserves existing and newly selected genres', () => {
    cy.visit('/discover/movies?genre=28');
    cy.contains('button', '1 Active Filter').click();
    cy.wait('@genres');
    cy.contains('span', /^Genres$/)
      .next('.react-select-container')
      .as('selector');
    cy.get('@selector').should('contain', 'Action');
    cy.get('@selector').find('input').type('Dra');
    cy.contains('.react-select__option', 'Drama').click();
    cy.get('@selector').should('contain', 'Action').and('contain', 'Drama');
    cy.get('@genres.all').should('have.length', 1);
    cy.get('button[aria-label="Close panel"]').click();
    cy.contains('button', '1 Active Filter').click();
    cy.contains('span', /^Genres$/)
      .next('.react-select-container')
      .should('contain', 'Action')
      .and('contain', 'Drama');
  });
});
