//! The models this coordinator sells, from `models.json`, each with its own price and tokenizer.
//! Adding a model is adding an entry there; nothing about models is written in the code.
use crate::{hex, proto::ModelFile, Sha256};
use serde::Deserialize;
use sha2::Digest;
use std::{fs, path::Path};
use tokenizers::{EncodeOptions, Tokenizer};

#[derive(Deserialize)]
struct File {
    sha256: String,
}

#[derive(Deserialize)]
struct Gguf {
    url: String,
    sha256: String,
    size: u64,
}

#[derive(Deserialize)]
struct Entry {
    id: String,
    tokenizer: File,
    /// The model itself, which nodes download.
    gguf: Gguf,
    context: u64,
    /// Bytes of memory a node needs for one call of `context` tokens.
    memory: u64,
    max_output_tokens: u64,
    price_per_1k_tokens: u64,
    /// The model's chat template fails unless there is a user message and at most one system
    /// message, at the start.
    #[serde(default)]
    strict_template: bool,
}

pub struct Model {
    pub id: String,
    /// Prompt and answer together must fit in this many tokens.
    pub context: u64,
    pub max_output_tokens: u64,
    /// Asset base units per 1000 reserved tokens.
    pub price_per_1k: u64,
    /// Its chat template takes one system message, at the start, and needs a user message.
    pub strict_template: bool,
    /// What a node is told when its owner picks this model.
    pub file: ModelFile,
    tokenizer: Tokenizer,
}

impl Model {
    pub fn count_tokens(&self, text: &str) -> Result<u64, String> {
        if text.is_empty() {
            return Ok(0);
        }
        let mut opts = EncodeOptions::default();
        opts.add_special_tokens = false;
        let enc = self.tokenizer.encode(text, &opts).wait();
        let enc = enc.map_err(|e| format!("{} tokenizer: {e}", self.id))?;
        Ok(enc.iter().map(|e| e.ids().len() as u64).sum())
    }
}

#[derive(Default)]
pub struct Catalog(Vec<Model>);

impl Catalog {
    /// Read the catalog and `<models_dir>/<id>.tokenizer.json` for each model.
    pub fn load(file: &Path, models_dir: &Path) -> Result<Catalog, String> {
        let json = fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
        Self::parse(&json, |id| {
            let p = models_dir.join(format!("{id}.tokenizer.json"));
            fs::read(&p)
                .map_err(|e| format!("{}: {e} (run scripts/fetch-tokenizers.sh)", p.display()))
        })
    }

    pub fn parse(
        json: &str,
        read_tokenizer: impl Fn(&str) -> Result<Vec<u8>, String>,
    ) -> Result<Catalog, String> {
        let entries: Vec<Entry> =
            serde_json::from_str(json).map_err(|e| format!("model catalog: {e}"))?;
        if entries.is_empty() {
            return Err("model catalog is empty".into());
        }
        let mut models: Vec<Model> = vec![];
        for e in entries {
            let id = e.id;
            // ids name files and sit in receipts, whose fields are separated by '|'
            let plain = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
            if id.is_empty() || !id.chars().all(plain) {
                return Err(format!(
                    "model id {id:?} may only use letters, digits and . _ -"
                ));
            }
            if models.iter().any(|m| m.id == id) {
                return Err(format!("model {id} is listed twice"));
            }
            let sizes_ok = (1..e.context).contains(&e.max_output_tokens);
            if !sizes_ok || e.context > u32::MAX as u64 || e.price_per_1k_tokens == 0 {
                return Err(format!(
                    "model {id}: needs a price above 0 and max_output_tokens between 1 and context"
                ));
            }
            // nodes refuse anything else, so say it here and not on every contributor's computer
            let sha_ok = crate::unhex32(&e.gguf.sha256).is_some();
            let from_hf = e.gguf.url.starts_with("https://huggingface.co/");
            if !sha_ok || !from_hf || e.gguf.size == 0 || e.memory <= e.gguf.size {
                return Err(format!(
                    "model {id}: gguf needs a https://huggingface.co/ url, a sha256 and a size, and memory must be above the size"
                ));
            }
            let raw = read_tokenizer(&id)?;
            if hex(&Sha256::digest(&raw)) != e.tokenizer.sha256 {
                return Err(format!("model {id}: tokenizer does not match its sha256"));
            }
            let tokenizer = tokenizers::from_bytes(&raw).map_err(|e| format!("model {id}: {e}"))?;
            models.push(Model {
                file: ModelFile {
                    id: id.clone(),
                    url: e.gguf.url,
                    sha256: e.gguf.sha256,
                    size: e.gguf.size,
                    context: e.context,
                    memory: e.memory,
                },
                id,
                context: e.context,
                max_output_tokens: e.max_output_tokens,
                price_per_1k: e.price_per_1k_tokens,
                strict_template: e.strict_template,
                tokenizer,
            });
        }
        Ok(Catalog(models))
    }

    pub fn get(&self, id: &str) -> Option<&Model> {
        self.0.iter().find(|m| m.id == id)
    }
    pub fn iter(&self) -> impl Iterator<Item = &Model> {
        self.0.iter()
    }
}
