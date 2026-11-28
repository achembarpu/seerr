const genre = {
  id: 28,
  name: 'Action',
  backdrops: Array(5).fill('/3BBjkQmdGacKYZtpmK2vIfuDmON.jpg'),
};

describe('Genre artwork', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/discover/genreslider/movie', [genre]);
    cy.intercept('GET', '/api/v1/discover/genreslider/tv', [genre]);
  });

  it('uses smaller artwork in both homepage sliders', () => {
    cy.intercept('GET', '/api/v1/settings/discover', [
      { id: 1, type: 6, enabled: true, isBuiltIn: true, order: 0 },
      { id: 2, type: 10, enabled: true, isBuiltIn: true, order: 1 },
    ]);
    cy.visit('/');
    for (const title of ['Movie Genres', 'Series Genres']) {
      cy.contains('.slider-header', title)
        .next('[data-testid=media-slider]')
        .find('img')
        .should('have.attr', 'src')
        .and('include', 'w780_filter');
    }
  });

  for (const type of ['movies', 'tv']) {
    it(`uses smaller artwork in the ${type} genre list`, () => {
      cy.visit(`/discover/${type}/genres`);
      cy.get('ul.cards-horizontal img')
        .should('have.attr', 'src')
        .and('include', 'w780_filter');
    });
  }
});
