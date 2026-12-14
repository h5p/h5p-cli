const { execSync } = require("child_process");
const fs = require('fs');
const superAgent = require('superagent');
const admZip = require("adm-zip");
const config = require('./configLoader.js');
const { upgradeContent } = require('./logic-content-upgrade.js');
// builds content from template and input
const fromTemplate = (template, input) => {
  for (let item in input) {
    template = template.replaceAll(`{${item}}`, input[item]);
  }
  return template;
}
// retrieves org & repoName from git url
const parseGitUrl = (gitUrl) => {
  const type = gitUrl.slice(0, 4);
  switch (type) {
    case 'git@': {
      gitUrl = gitUrl.replace('git@', '');
      gitUrl = gitUrl.replace('.git', '');
      let pieces = gitUrl.split(':');
      const host = pieces[0];
      pieces = pieces[1].split('/');
      return {
        host,
        org: pieces[0],
        repoName: pieces[1]
      }
      break;
    }
    case 'http': {
      gitUrl = gitUrl.replace('https://', '');
      gitUrl = gitUrl.replace('.git', '');
      const pieces = gitUrl.split('/');
      return {
        host: pieces[0],
        org: pieces[1],
        repoName: pieces[2]
      }
      break;
    }
  }
}
// get file from source and optionally parse it as JSON
const getFile = async (source, parseJson) => {
  const local = source.indexOf('http') !== 0 ? true : false;
  let output;
  if (local) {
    if (!fs.existsSync(source)) {
      return '';
    }
    output = fs.readFileSync(source, 'utf-8');
  }
  else {
    output = (await superAgent.get(source).set('User-Agent', 'h5p-cli').ok(res => [200, 404].includes(res.status))).text;
  }
  if (output == '404: Not Found') {
    return '';
  }
  if (parseJson) {
    output = JSON.parse(output);
  }
  return output;
}
// clone repo and retrieve file
const getRepoFile = (gitUrl, path, branch = 'master', parseJson, cleanStart) => {
  const { repoName } = parseGitUrl(gitUrl);
  // Sanitize ref for the temp folder name so branches with "/" (feat/foo) don't create nested paths.
  const target = `${config.folders.temp}/${repoName}_${String(branch).replace(/[^\w.-]/g, '_')}`;
  const filePath = `${target}/${path}`;
  if (cleanStart) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  if (!fs.existsSync(target)) {
    execSync(`git clone ${gitUrl} ${target} --branch ${branch}`, { stdio : 'pipe' }).toString();
  }
  if (!fs.existsSync(filePath)) {
    return '';
  }
  const data = fs.readFileSync(filePath, 'utf-8');
  return parseJson ? JSON.parse(data) : data;
}
// generates list of files and their relative paths in a folder tree
const getFileList = (folder) => {
  const output = [];
  let toDo = [folder];
  let list = [];
  const compute = () => {
    for (let item of list) {
      const dirs = fs.readdirSync(item);
      for (let entry of dirs) {
        const file = `${item}/${entry}`;
        if (fs.lstatSync(file).isDirectory()) {
          toDo.push(file);
        }
        else {
          output.push(file);
        }
      }
    }
  }
  while (toDo.length) {
    list = toDo;
    toDo = [];
    compute();
  }
  return output;
}

/**
 * Visit the library options selected in content, including those nested in groups and lists.
 *
 * @param {Object} field H5P semantics field describing the value.
 * @param {*} value Content value for this field.
 * @param {function(Object): void} onLibrary Called with each selected subcontent object,
 *   including its versioned library reference and params.
 * @param {boolean} [flatten=true] Read a single-field group's value directly as its
 *   child's value unless the group is marked as subcontent. Pass false for the root group.
 */
function visitSelectedSubcontent(field, value, onLibrary, flatten = true) {
  if (value == null) return;
  switch (field.type) {
    case 'group':
      if (field.fields.length === 1 && flatten && !field.isSubContent) {
        visitSelectedSubcontent(field.fields[0], value, onLibrary);
      }
      else {
        for (const name of Object.keys(value)) {
          const child = field.fields.find(item => item.name === name);
          if (child) {
            visitSelectedSubcontent(child, value[name], onLibrary);
          }
        }
      }
      break;
    case 'list':
      if (Array.isArray(value)) {
        for (const item of value.slice(0, field.max)) {
          visitSelectedSubcontent(field.field, item, onLibrary);
        }
      }
      break;
    case 'library':
      if (value.library && field.options.some(option => (option.name || option) === value.library)) {
        onLibrary(value);
      }
      break;
  }
}

const libraryReference = ({ machineName, majorVersion, minorVersion }) =>
  `${machineName} ${majorVersion}.${minorVersion}`;

/**
 * Get dependency list and folders (libraries) needed for export.
 *
 * @param {string} mainReference Main library machine name, with or without version (e.g. "H5P.Text" or "H5P.Text 1.0")
 * @param {Object} content Parsed content.json for the main library.
 * @param {Object<string, string>} libraryDirs Installed folder names.
 * @returns {{folders: Map<string, string>, dependencyLists: Object}} folders containing the libraries, and a list of
 * the dependencies.
 */
const selectExportLibraries = (mainReference, content, libraryDirs) => {
  const loaded = new Map();
  const folders = new Map();
  const seen = new Set();
  const dependencyLists = {};

  const load = (reference) => {
    const folder = libraryDirs[reference];
    if (!folder) throw new Error(`library ${reference} used by content is not installed`);
    if (!loaded.has(folder)) {
      const directory = `${config.folders.libraries}/${folder}`;
      const library = JSON.parse(fs.readFileSync(`${directory}/library.json`, 'utf-8'));
      loaded.set(folder, { library, directory, folder });
    }
    return loaded.get(folder);
  };

  const visit = (dependency, type) => {
    // Mark each library before descending to stop cycles. Track each type separately
    // because a library used by the editor can also be required for playback.
    const key = `${type}-${dependency.machineName}`;
    if (seen.has(key)) return;
    seen.add(key);

    const { library, folder } = load(libraryReference(dependency));
    const { machineName, majorVersion, minorVersion } = library;
    folders.set(folder, `${machineName}-${majorVersion}.${minorVersion}`);
    for (const childType of ['dynamic', 'preloaded', 'editor']) {
      // A preload reached through an editor dependency is itself editor-only on this path.
      const effectiveType = type === 'editor' && childType === 'preloaded' ? 'editor' : childType;
      for (const child of library[`${childType}Dependencies`] || []) {
        visit(child, effectiveType);
      }
    }
    // Add playback libraries after their dependencies. Editor-only libraries
    // are already included in the folders collected for the archive.
    if (type !== 'editor') {
      const property = `${type}Dependencies`;
      (dependencyLists[property] ??= []).push({ machineName, majorVersion, minorVersion });
    }
  };

  // Resolve selected subcontent first, then the dependencies declared by its parent.
  const visitContent = (reference, params) => {
    const entry = load(reference);
    if (!entry.semantics) {
      const file = `${entry.directory}/semantics.json`;
      entry.semantics = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : [];
    }
    // The top-level params object is never flattened, even with a single field.
    const root = { type: 'group', fields: entry.semantics };
    visitSelectedSubcontent(root, params, child => {
      visitContent(child.library, child.params);
    }, false);
    visit(entry.library, 'preloaded');
  };

  visitContent(mainReference, content);
  return { folders, dependencyLists };
};

module.exports = {
  // debug console log
  log: function (message) {
    if (process.argv[2] === 'server') {
      return;
    }
    console.log(message);
  },
  // debug process.stdout.write
  write: function (message) {
    if (process.argv[2] === 'server') {
      return;
    }
    process.stdout.write(message);
  },
  // imports content type from zip archive file in the .h5p format
  import: (folder, archive) => {
    const target = `${config.folders.temp}/${folder}`;
    new admZip(archive).extractAllTo(target);
    fs.renameSync(`${target}/content`, `content/${folder}`);
    fs.renameSync(`${target}/h5p.json`, `content/${folder}/h5p.json`);
    fs.rmSync(target, { recursive: true, force: true });
    return folder;
  },
  // creates zip archive export file in the .h5p format
  export: async (library, folder) => {
    const libraryDirs = await module.exports.parseLibraryFolders(true);
    const registry = await module.exports.getRegistry();
    const mainLibrary = registry.regular[library].id;
    // Get path to temporary folder where export will be contained.
    const target = `${config.folders.temp}/${folder}`;
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target);
    fs.cpSync(`content/${folder}`, `${target}/content`, { recursive: true });
    // Copy everything from the content over to the tmp folder, but delete sessions.
    fs.renameSync(`${target}/content/h5p.json`, `${target}/h5p.json`);
    fs.rmSync(`${target}/content/sessions`, { recursive: true, force: true });
    // Use the main library version recorded in h5p.json when available.
    const content = JSON.parse(fs.readFileSync(`${target}/content/content.json`, 'utf-8'));
    const info = JSON.parse(fs.readFileSync(`${target}/h5p.json`, 'utf-8'));
    const main = info.preloadedDependencies?.find(item => item.machineName === mainLibrary);
    // Get the dependencies needed for h5p.json, and the folders needed for the zip.
    const { folders, dependencyLists } = selectExportLibraries(main ? libraryReference(main) : mainLibrary, content, libraryDirs);
    // Copy the selected libraries into versioned folders and update the package metadata.
    for (const [source, destination] of folders) {
      fs.cpSync(`${config.folders.libraries}/${source}`, `${target}/${destination}`, { recursive: true });
    }
    info.mainLibrary = mainLibrary;
    Object.assign(info, dependencyLists);
    fs.writeFileSync(`${target}/h5p.json`, JSON.stringify(info));
    // Apply the configured file filters while building the .h5p archive.
    const files = getFileList(target);
    const zip = new admZip();
    for (let item of files) {
      const file = item;
      item = item.replace(target, '');
      let path = item.split('/');
      const name = path.pop();
      if (config.files.patterns.ignored.test(name) || !config.files.patterns.allowed.test(name)) {
        continue;
      }
      path = path.join('/');
      zip.addLocalFile(file, path);
    }
    const zipped = `${target}.h5p`;
    zip.writeZip(zipped);
    fs.rmSync(target, { recursive: true, force: true });
    return zipped;
  },
  /* retrieves list of h5p librarie
  ignoreFile - if true file is overwritten with online data */
  getRegistry: async (ignoreFile) => {
    let list;
    if (!ignoreFile && fs.existsSync(config.registry)) {
      list = JSON.parse(fs.readFileSync(config.registry, 'utf-8'));
    }
    else {
      list = await getFile(config.urls.registry, true);
    }
    const output = {
      regular: {},
      reversed: {}
    }
    for (let item in list) {
      if (list[item].repo) {
        if (!list[item].repoName) {
          list[item].repoName = list[item].repo.url.split('/').slice(-1)[0];
        }
        if (!list[item].org) {
          list[item].org = list[item].repo.url.split('/').slice(3, 4)[0];
        }
      }
      if (!list[item].shortName) {
        list[item].shortName = list[item].repoName;
      }
      delete list[item].resume;
      delete list[item].fullscreen;
      delete list[item].xapiVerbs;
      output.reversed[list[item].id] = list[item];
      output.regular[list[item].shortName] = list[item];
    }
    if (ignoreFile) {
      fs.writeFileSync(config.registry, JSON.stringify(list));
    }
    return output;
  },
  /* computes list of library dependencies in their correct load order
  mode - 'view' or 'edit' to compute non-editor or editor dependencies
  version - optional version to compute; defaults to 'master'
  folder - optional local library folder to use instead of git repo; use "" to ignore */
  computeDependencies: async (library, mode, version, folder) => {
    module.exports.log(`> ${library} deps ${mode}`);
    version = version || 'master';
    let level = -1;
    let registry = {};
    const toDo = {};
    const cache = {};
    const done = {};
    const weights = {};
    toDo[library] = {
      parent: '',
      version,
      folder
    };
    const libraryDirs = await module.exports.parseLibraryFolders();
    const getOptionals = async (dep, org, repoName, version, dir) => {
      if (cache[dep].optionals) {
        return cache[dep].optionals;
      }
      cache[dep].semantics = dir ? await getFile(`${config.folders.libraries}/${dir}/semantics.json`, true)
        : getRepoFile(fromTemplate(config.urls.library.clone, { org, repo: repoName }), 'semantics.json', version, true);
      cache[dep].optionals = parseSemanticLibraries(cache[dep].semantics);
      return cache[dep].optionals;
    }
    const latestPatch = (org, repo, version) => {
      const tags = module.exports.tags(org, repo);
      const prefix = `${version}.`;
      let best = -1;
      for (const item of tags) {
        if (!item.startsWith(prefix)) {
          continue;
        }
        const patch = parseInt(item.slice(prefix.length), 10);
        if (Number.isFinite(patch) && patch > best) {
          best = patch;
        }
      }
      if (best > -1) {
        return `${version}.${best}`;
      }
      module.exports.log(`>> ! ${repo} ${version} has no tag, using master`);
      return 'master';
    };
    // determine if dependency needs to be processed
    const handleDepListEntry = (machineName, parent, ver, dir) => {
      const lib = registry.reversed[machineName];
      const entry = lib?.shortName;
      if (!entry) {
        const optional = isOptional(cache[parent], machineName);
        if (!done[level][machineName] || done[level][machineName].optional) {
          done[level][machineName] = { optional, parent };
        }
        const parentVersion = `${done[level][parent].version.major}.${done[level][parent].version.minor}.${done[level][parent].version.patch}`;
        process.stdout.write(`\n!!! ${optional ? 'optional' : 'required'} library ${machineName} ${ver} not found in registry; required by ${parent} (${parentVersion}) `);
        return;
      }
      const version = ver == 'master' ? ver : latestPatch(lib.org, entry, ver);
      if (!done[level][entry]?.id && !toDo[entry]?.parent) {
        toDo[entry] = { parent, version, folder: dir };
      }
      weights[entry] = weights[entry] ? weights[entry] + 1 : 1;
      return;
    }
    // determine if a library is a soft dependency of its parent
    const isOptional = (parent, machineName) => {
      if (!parent) {
        return false;
      }
      if (parent && parent.optional) {
        return true;
      }
      const finder = (element) => element.machineName === machineName;
      if (parent?.preloadedDependencies?.find(finder) !== undefined || parent?.editorDependencies?.find(finder) !== undefined) {
        return false;
      }
      return true;
    }
    const compute = async (org, dep, version) => {
      const parent = toDo[dep].parent ? `/${toDo[dep].parent}` : '';
      const lastParent = registry.regular[toDo[dep].parent]?.requiredBy[registry.regular[toDo[dep].parent]?.requiredBy.length - 1] || '';
      const requiredByPath = lastParent + parent;
      if (pathHasDuplicates(requiredByPath)) {
        delete toDo[dep];
        return;
      }
      if (registry.regular[dep].requiredBy && registry.regular[dep].requiredBy.includes(requiredByPath)) {
        delete toDo[dep];
        return;
      }
      done[level][dep] = registry.regular[dep];
      let list;
      const { repoName } = registry.regular[dep]?.repo?.url ? parseGitUrl(registry.regular[dep].repo.url) : dep;
      if (cache[dep]) {
        list = cache[dep];
      }
      else {
        list = toDo[dep].folder ? await getFile(`${config.folders.libraries}/${toDo[dep].folder}/library.json`, true)
          : getRepoFile(fromTemplate(config.urls.library.clone, { org, repo: repoName }), 'library.json', version, true);
        cache[dep] = list;
      }
      if (!list.title) {
        throw new Error(`missing library.json for ${toDo[dep].folder || dep}`);
      }
      done[level][dep].title = list.title;
      done[level][dep].version = {
        major: list.majorVersion,
        minor: list.minorVersion,
        patch: list.patchVersion
      }
      done[level][dep].runnable = list.runnable;
      done[level][dep].fullscreen = list.fullscreen;
      done[level][dep].optional = registry.regular[dep].optional === false ? false : isOptional(cache[toDo[dep].parent], list.machineName);
      cache[dep].optional = done[level][dep].optional;
      module.exports.write(`>> ${dep} required by ${toDo[dep].parent} (${done[level][dep].optional ? 'optional' : 'required'}) ... `);
      done[level][dep].preloadedJs = list.preloadedJs || [];
      done[level][dep].preloadedCss = list.preloadedCss || [];
      done[level][dep].preloadedDependencies = list.preloadedDependencies || [];
      done[level][dep].editorDependencies = list.editorDependencies || [];
      done[level][dep].metadataSettings = list.metadataSettings;
      if (!done[level][dep].requiredBy) {
        done[level][dep].requiredBy = [];
      }
      done[level][dep].requiredBy.push(requiredByPath);
      done[level][dep].level = level;
      // Fetch semantics from the same ref we used for library.json. Rewriting a branch
      // name to major.minor.patch breaks when that patch is unreleased (no such tag).
      const optionals = await getOptionals(dep, org, repoName, version, toDo[dep].folder);
      if (list.preloadedDependencies) {
        for (let item of list.preloadedDependencies) {
          let ver = version == 'master' ? version : `${item.majorVersion}.${item.minorVersion}`;
          const dir = folder ? libraryDirs[item.machineName] : null;
          handleDepListEntry(item.machineName, dep, ver, dir);
        }
      }
      for (let item in optionals) {
        let ver = version == 'master' ? version : optionals[item].version;
        const dir = folder ? libraryDirs[item] : null;
        handleDepListEntry(item, dep, ver, dir);
      }
      if (mode == 'edit' && list.editorDependencies) {
        for (let item of list.editorDependencies) {
          let ver = version == 'master' ? version : `${item.majorVersion}.${item.minorVersion}`;
          const dir = folder ? libraryDirs[item.machineName] : null;
          handleDepListEntry(item.machineName, dep, ver, dir);
        }
      }
      delete toDo[dep];
      module.exports.log('done');
    }
    registry = await module.exports.getRegistry();
    if (!folder && !registry.regular[library]) {
      throw new Error(`unregistered ${library} library`);
    }
    while (Object.keys(toDo).length) {
      level++;
      module.exports.log(`>> on level ${level}`);
      done[level] = {};
      for (let item in toDo) {
        await compute(registry.regular[item].org, item, toDo[item].version);
      }
    }
    let output = {};
    for (let i = level; i >= 0; i--) {
      const keys = Object.keys(done[i]);
      keys.sort((a, b) => {
        return weights[b] - weights[a];
      });
      for (let key of keys) {
        if (!output[key] || output[key]?.optional) {
          output[key] = done[i][key];
        }
        if (!done[i][key].id) {
          continue;
        }
      }
    }
    module.exports.write('\n');
    return output;
  },
  // list tags for library using git
  tags: (org, repo, mainBranch = 'master') => {
    const library = getRepoFile(fromTemplate(config.urls.library.clone, { org, repo }), 'library.json', mainBranch, true);
    const label = `${repo}_${mainBranch}`;
    const folder = `${config.folders.temp}/${label}`;
    if (!fs.existsSync(folder)) {
      module.exports.clone(org, repo, mainBranch, label);
    }
    execSync(`git checkout ${mainBranch}`, { cwd: folder, stdio : 'pipe' });
    execSync(`git pull origin ${mainBranch}`, { cwd: folder, stdio : 'pipe' });
    const tags = execSync('git tag', { cwd: folder }).toString().split('\n');
    const output = [];
    for (let item of tags) {
      if (!item) {
        continue;
      }
      output.push(item);
    }
    output.sort((a, b) => {
      a = a.split('.');
      b = b.split('.');
      return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
    });
    return output;
  },
  // download & unzip repository
  download: async (org, repo, version, target) => {
    const blob = (await superAgent.get(fromTemplate(config.urls.library.zip, { org, repo, version })))._body;
    const zipFile = `${config.folders.temp}/temp.zip`;
    fs.writeFileSync(zipFile, blob);
    new admZip(zipFile).extractAllTo(config.folders.libraries);
    fs.rmSync(zipFile);
    fs.renameSync(`${config.folders.libraries}/${repo}-master`, target);
  },
  // clone repository using git
  clone: (org, repo, branch, target) => {
    return execSync(`git clone ${fromTemplate(config.urls.library.clone, {org, repo})} ${target} --branch ${branch}`, { cwd: config.folders.libraries }).toString();
  },
  /* clones/downloads dependencies to libraries folder using git and runs relevant npm commands
  mode - 'view' or 'edit' to fetch non-editor or editor libraries
  latest - if true master branch versions of libraries are used
  toSkip - optional array of libraries to skip; after a library is parsed by the function it's auto-added to the array so it's skipped for efficiency
  ref - optional git tag/branch: dependency list is read from this ref's library.json;
        only the target library is cloned at ref; deps try that tree's versions, then master */
  getWithDependencies: async (action, library, mode, latest, toSkip = [], ref = null) => {
    const list = await module.exports.computeDependencies(library, mode, ref);
    for (let item in list) {
      if (toSkip.indexOf(item) != -1) {
        continue;
      }
      toSkip.push(item);
      if (!list[item].id) {
        if (list[item].optional) {
          console.log(`> skipping optional unregistered ${item} library`);
          continue;
        }
        else {
          throw new Error(`unregistered ${item} library`);
        }
      }
      const label = `${list[item].id}-${list[item].version.major}.${list[item].version.minor}`;
      const listVersion = `${list[item].version.major}.${list[item].version.minor}.${list[item].version.patch}`;

      const useRef = ref && item === library;
      let version;
      if (useRef) {
        version = ref;
      }
      else if (latest) {
        version = 'master';
      }
      else {
        version = listVersion;
      }
      const folder = `${config.folders.libraries}/${label}`;
      if (fs.existsSync(folder)) {
        if (latest && !useRef && !process.env.H5P_NO_UPDATES) {
          console.log(`>> ~ updating to ${list[item].repoName} ${listVersion}`);
          execSync(`git checkout master`, { cwd: folder, stdio : 'pipe' });
          console.log(execSync('git pull origin', { cwd: folder }).toString());
        }
        else {
          console.log(`>> ~ skipping updates for ${list[item].repoName} ${useRef ? ref : listVersion}`);
        }
        continue;
      }
      console.log(`>> + installing ${list[item].repoName} ${useRef ? version : listVersion}`);
      if (action == 'download' && !useRef) {
        await module.exports.download(list[item].org, list[item].repoName, version, folder);
      }
      else {
        try {
          console.log(module.exports.clone(list[item].org, list[item].repoName, version, label));
        }
        catch (error) {
          // Target ref must exist; deps may reference untagged patches in library.json.
          if (useRef || version === 'master') {
            throw error;
          }
          console.log(`>> ! ${list[item].repoName} ${version} not found, falling back to master`);
          if (fs.existsSync(folder)) {
            fs.rmSync(folder, { recursive: true, force: true });
          }
          console.log(module.exports.clone(list[item].org, list[item].repoName, 'master', label));
        }
      }
      const packageFile = `${folder}/package.json`;
      if (!fs.existsSync(packageFile)) {
        continue;
      }
      const info = JSON.parse(fs.readFileSync(packageFile));
      if (!info?.scripts?.build) {
        continue;
      }
      console.log('>>> npm install --ignore-scripts');
      console.log(execSync('npm install --ignore-scripts', {cwd: folder}).toString());
      console.log('>>> npm run build');
      console.log(execSync('npm run build', {cwd: folder}).toString());
      fs.rmSync(`${folder}/node_modules`, { recursive: true, force: true });
    }
    return toSkip;
  },
  /* checks if dependencies are installed for a given library;
  returns a report with boolean statuses; the overall status is reflected under the "ok" attribute;*/
  verifySetup: async (library) => {
    const registry = await module.exports.getRegistry();
    const libraryDirs = await module.exports.parseLibraryFolders();
    const libFolder = libraryDirs[registry.regular[library].id];
    const output = {
      registry: registry.regular[library] ? true : false,
      libraries: {},
      ok: true
    }
    if (!output.registry) {
      output.ok = false;
    }
    let list = await module.exports.computeDependencies(library, 'view', null, libFolder);
    list = {...list, ...await module.exports.computeDependencies(library, 'edit', null, libFolder)};
    for (let item in list) {
      if (!list[item]?.id) {
        output.libraries[item] = {
          optional: list[item].optional,
          present: false
        }
        if (!list[item].optional) {
          output.ok = false;
        }
        continue;
      }
      const label = `${list[item].id}-${list[item].version.major}.${list[item].version.minor}`;
      output.libraries[label] = {
        optional: list[item].optional,
        present: fs.existsSync(`${config.folders.libraries}/${libraryDirs[list[item].id]}`)
      }
      if (!list[item].optional && !output.libraries[label].present) {
        output.ok = false;
      }
    }
    return output;
  },
  // generates h5p.json file with info describing the library in the specified folder
  generateInfo: async (folder, library) => {
    const registry = await module.exports.getRegistry();
    const libraryDirs = await module.exports.parseLibraryFolders();
    const libFolder = libraryDirs[registry.regular[library].id];
    const target = `content/${folder}`;
    let libs = await module.exports.computeDependencies(library, 'view', null, libFolder);
    const editLibs = await module.exports.computeDependencies(library, 'edit', null, libFolder);
    libs = {...libs, ...editLibs};
    const map = {};
    const preloadedDependencies = [];
    for (let item in libs) {
      if (libs[item].optional) { continue; }
      for (let predep of (libs[item].preloadedDependencies || [])) {
        if (map[predep.machineName]) {
          continue;
        }
        map[predep.machineName] = true;
        preloadedDependencies.push(predep);
      }
    }
    preloadedDependencies.push({
      machineName: libs[library].id,
      minorVersion: libs[library].version.minor,
      majorVersion: libs[library].version.major,
    });
    const info = {
      title: folder,
      language: 'en',
      mainLibrary: libs[library].id,
      license: 'U',
      defaultLanguage: 'en',
      embedTypes: ['div'],
      preloadedDependencies
    };
    fs.writeFileSync(`${target}/h5p.json`, JSON.stringify(info));
  },
  // upgrades content via current main library upgrades.js scripts
  upgrade: async (folder, library) => {
    const registry = await module.exports.getRegistry();
    const libraryDirs = await module.exports.parseLibraryFolders();
    const libFolder = libraryDirs[registry.regular[library].id];
    const lib = (await module.exports.computeDependencies(library, 'view', null, libFolder))[library];
    const info = JSON.parse(fs.readFileSync(`content/${folder}/h5p.json`, 'utf-8'));
    /*
     * Content upgrade scripts are only supposed to be able to upgrade metadata attributed, @see https://github.com/h5p/h5p-php-library/blob/master/js/h5p-content-upgrade-process.js#L130-L132
     * and does not store all of them in h5p.json @see https://github.com/h5p/h5p-php-library/blob/d496868189f6bdb37a54138754cc31ac9cffc0ba/h5p.classes.php#L681
     * so we only need these.
     */
    const metadataAttributesInH5PJSON = [
      'title', 'authors', 'changes', 'source', 'license', 'licenseVersion', 'licenseExtras', 'authorComments',
      'yearsFrom', 'yearsTo'
    ];
    const metadata = {};
    for (let item of metadataAttributesInH5PJSON) {
      metadata[item] = info[item];
    }
    let mainLib = {};
    for (let item of info.preloadedDependencies) {
      if (item.machineName == lib.id) {
        mainLib = item;
        break;
      }
    }
    mainLib.majorVersion = parseInt(mainLib.majorVersion);
    mainLib.minorVersion = parseInt(mainLib.minorVersion);
    lib.version.major = parseInt(lib.version.major);
    lib.version.minor = parseInt(lib.version.minor);
    if (lib.version.major <= mainLib.majorVersion && lib.version.minor <= mainLib.minorVersion) {
      return;
    }
    const getUpgradesScript = (machineName) => {
      const upgradesFile = `${config.folders.libraries}/${libraryDirs[machineName]}/upgrades.js`;
      if (!fs.existsSync(upgradesFile)) {
        return;
      }
      return eval(fs.readFileSync(upgradesFile, 'utf-8'));
    };
    const getLatestLibraryVersion = (machineName) => {
      const libraryJson = `${config.folders.libraries}/${libraryDirs[machineName]}/library.json`;
      if (!fs.existsSync(libraryJson)) {
        return;
      }
      const version = JSON.parse(fs.readFileSync(libraryJson, 'utf-8'));
      return {
        major: parseInt(version.majorVersion),
        minor: parseInt(version.minorVersion)
      };
    }
    const contentFile = `content/${folder}/content.json`;
    let content = fs.readFileSync(contentFile, 'utf-8');
    const backupContent = content;
    content = JSON.parse(content);
    // Incorporate H5P.json info into general params structure to avoid extra handling
    const input = {
      params: content,
      metadata: metadata,
      library: `${info.mainLibrary} ${mainLib.majorVersion}.${mainLib.minorVersion}`,
    };
    const { params: upgradedParams, metadata: upgradedMetadata } =
      upgradeContent(input, getUpgradesScript, getLatestLibraryVersion);
    for (let attribute in metadata) {
      if (upgradedMetadata[attribute] !== undefined && upgradedMetadata[attribute] !== null) {
        info[attribute] = upgradedMetadata[attribute];
      }
    }
    const label = `${mainLib.majorVersion}.${mainLib.minorVersion}`;
    fs.writeFileSync(`content/${folder}/${label}_content.json`, backupContent);
    fs.writeFileSync(`content/${folder}/${label}_h5p.json`, JSON.stringify(info));
    fs.writeFileSync(contentFile, JSON.stringify(upgradedParams));
    module.exports.generateInfo(folder, library);
  },
  parseLibraryFolders: async (includeVersions = false) => {
    const registry = await module.exports.getRegistry();
    const output = {};
    const dirs = fs.readdirSync(config.folders.libraries);
    for (let folder of dirs) {
      const libraryFile = `${config.folders.libraries}/${folder}/library.json`;
      if (!fs.existsSync(libraryFile)) {
        continue;
      }
      const info = await module.exports.getFile(libraryFile, true);
      const id = info.machineName;
      output[id] = folder;
      if (includeVersions) {
        output[libraryReference(info)] = folder;
      }
      if (!registry.reversed[id]) {
        registry.reversed[id] =
        {
          "id": id,
          "title": info.title,
          "author": info.author,
          "runnable": info.runnable,
          "shortName": module.exports.machineToShort(id)
        }
        fs.writeFileSync(config.registry, JSON.stringify(registry.reversed));
        console.log(`> registered local library ${id}`);
      }
    }
    return output;
  },
  machineToShort: (machineName) => {
    machineName = machineName.replace('H5PEditor', 'H5P-Editor');
    return machineName.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase().replace('.', '-');
  },
  registryEntryFromRepoUrl: function(gitUrl) {
    let { host, org, repoName } = parseGitUrl(gitUrl);
    const list = getRepoFile(gitUrl, 'library.json', 'master', true);
    const shortName = module.exports.machineToShort(list.machineName);
    const type = host.split('.')[0];
    const output = {};
    output[list.machineName] = {
      id: list.machineName,
      title: list.title,
      repo: {
        type: type,
        url: `https://${host}/${org}/${repoName}`
      },
      author: list.author,
      runnable: list.runnable,
      shortName,
      repoName,
      org
    }
    return output;
  },
  fromTemplate,
  parseGitUrl,
  getFile,
  getFileList
}
// determines if provided path has duplicate entries; entries are separated by '/';
const pathHasDuplicates = (path) => {
  const ledger = {};
  const list = path.split('/');
  for (let item of list) {
    if (ledger[item]) {
      return true;
    }
    else {
      ledger[item] = true;
    }
  }
  return false;
}
// parses semantics array of objects for entries of library type
const parseSemanticLibraries = (entries) => {
  if (!Array.isArray(entries)) {
    return {};
  }
  let toDo = [];
  let list = [];
  const output = {};
  const parseList = () => {
    toDo = [];
    for (let obj of list) { // go through semantics array entries
      if (obj?.type === 'library' && Array.isArray(obj?.options)) {
        for (let lib of obj.options) {
          const parts = lib.split(' ');
          output[parts[0]] = {
            name: parts[0],
            version: parts[1]
          };
        }
        continue;
      }
      for (let attr in obj) { // go through entry attributes
        if (attr === 'fields' && Array.isArray(obj[attr])) {
          for (let item of obj[attr]) {
            if (item?.type === 'library' && Array.isArray(item?.options)) {
              for (let lib of item.options) {
                const parts = lib.split(' ');
                output[parts[0]] = {
                  name: parts[0],
                  version: parts[1]
                };
              }
            }
            else {
              toDo.push(item);
            }
          }
        }
        if (typeof obj[attr] === 'object' && !Array.isArray(obj[attr])) {
          toDo.push(obj[attr]);
        }
      }
    }
    list = toDo;
  }
  list = entries;
  while (list.length) {
    parseList();
  }
  return output;
}
