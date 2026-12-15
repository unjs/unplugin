module.exports = {
  get Compiler() {
    throw new Error('Unrelated Compiler getter must not be evaluated')
  },
}
