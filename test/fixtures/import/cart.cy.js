describe('Cart', () => {
  it('adds an item', () => {
    cy.visit('/products');
    cy.contains('Add to cart').click();
    cy.get('[data-test=qty]').select('2');
    cy.get('#email').type('a@b.c');
    cy.contains('Cart: 1').should('be.visible');
    cy.url().should('include', '/products');
    cy.wait(500);
  });
});
