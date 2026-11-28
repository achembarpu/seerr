describe('Rotating backgrounds', () => {
  it('loads the current and next image ahead of each transition', () => {
    cy.clock(Date.now(), ['setInterval', 'clearInterval']);
    cy.intercept('GET', '/api/v1/backdrops', [
      '/first.jpg',
      '/second.jpg',
      '/third.jpg',
      '/fourth.jpg',
    ]).as('backdrops');
    cy.intercept('GET', 'https://image.tmdb.org/t/p/**', {
      statusCode: 204,
    });

    cy.visit('/login');
    cy.wait('@backdrops');
    cy.get('img[src*="/t/p/"]').should('have.length', 2);
    cy.get('img[src*="/first.jpg"]')
      .parent()
      .should('have.class', 'opacity-100');
    cy.get('img[src*="/second.jpg"]')
      .parent()
      .should('have.class', 'opacity-0');
    cy.get('img[src*="/third.jpg"]').should('not.exist');

    cy.tick(6000);
    cy.get('img[src*="/second.jpg"]')
      .parent()
      .should('have.class', 'opacity-100');
    cy.get('img[src*="/third.jpg"]').should('exist');
    cy.get('img[src*="/fourth.jpg"]').should('not.exist');
    cy.tick(6000);
    cy.get('img[src*="/third.jpg"]')
      .parent()
      .should('have.class', 'opacity-100');
    cy.get('img[src*="/fourth.jpg"]').should('exist');
    cy.get('img[src*="/first.jpg"]').should('not.exist');
  });
});
