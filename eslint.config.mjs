import tseslint from 'typescript-eslint';
import obsidian from 'eslint-plugin-obsidianmd';

const checker=obsidian.configs.recommended;
const {rules:directiveRules}=checker.find(config=>config.rules?.['eslint-comments/no-restricted-disable']);
const {'eslint-comments':directivePlugin}=checker.find(config=>config.plugins?.['eslint-comments']).plugins;

export default [{
  files:['src/**/*.ts'],
  languageOptions:{parser:tseslint.parser,parserOptions:{projectService:true,tsconfigRootDir:import.meta.dirname}},
  plugins:{'@typescript-eslint':tseslint.plugin,obsidianmd:obsidian,'eslint-comments':directivePlugin},
  rules:{
    ...directiveRules,
    'obsidianmd/no-global-this':'error',
    'obsidianmd/no-static-styles-assignment':'error',
    'obsidianmd/prefer-create-el':'error',
    'obsidianmd/prefer-window-timers':'error',
    '@typescript-eslint/no-unsafe-argument':'error',
    '@typescript-eslint/no-unsafe-member-access':'error',
    '@typescript-eslint/no-unsafe-assignment':'error',
    '@typescript-eslint/no-unsafe-return':'error',
    '@typescript-eslint/no-unnecessary-type-assertion':'error',
    '@typescript-eslint/no-unused-vars':['error',{argsIgnorePattern:'^_',caughtErrorsIgnorePattern:'^_'}],
    '@typescript-eslint/no-deprecated':'error',
    '@typescript-eslint/unbound-method':'error',
    'no-control-regex':'error',
    'no-useless-escape':'error',
    'no-empty':'error'
  }
}];
