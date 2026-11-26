describe('Startup', () => {
  it('sends one flat set of translations in the initial page', () => {
    cy.visit('/');

    cy.get('script#__NEXT_DATA__')
      .invoke('text')
      .then((text) => {
        const messages = JSON.parse(text).props.messages;
        expect(messages).to.have.property('components.Discover.discover');
        expect(messages['components.Discover.discover']).to.be.a('string');
        expect(messages).not.to.have.property('default');
      });
  });
});
