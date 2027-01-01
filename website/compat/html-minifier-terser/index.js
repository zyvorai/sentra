"use strict";

// Stand-in for upstream html-minifier-terser. It does not minify: Docusaurus is set to use
// the SWC HTML minifier (future.faster.swcHtmlMinimizer), and html-webpack-plugin only
// passes its own template through here.
exports.minify = async (html) => html;
